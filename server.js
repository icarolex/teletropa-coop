// Teletropa — servidor relay do co-op online (2 jogadores)
// Node puro, ZERO dependências (mesmo espírito do Completa Aí!):
// WebSocket implementado na mão (RFC 6455, só texto) pra não precisar
// instalar nada no Render free. O servidor NÃO roda o jogo: ele só
// cria a sala com código e repassa as mensagens entre os dois
// jogadores. Quem manda no jogo é o anfitrião (host autoritativo).
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const salas = new Map(); // codigo -> { codigo, host, guest, criadaEm, ultimaAtividade }
const MAX_MSG = 64 * 1024;
// Se o jogador sair pro WhatsApp (ou o celular fechar o jogo), a sala
// fica guardada por 30 min e ele reconecta com o mesmo código/token.
const TEMPO_GUARDAR_SALA = Number(process.env.COOP_GUARDAR_MS || 30 * 60 * 1000);

function novoToken() {
  return crypto.randomBytes(18).toString('base64url');
}
function novoCodigo() {
  const letras = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let c;
  do {
    c = [...crypto.randomBytes(5)].map(b => letras[b % letras.length]).join('');
  } while (salas.has(c));
  return c;
}

// ---------- WebSocket mínimo (texto, ping/pong, close) ----------
function aceitarUpgrade(req, socket) {
  const chave = req.headers['sec-websocket-key'];
  if (!chave) { socket.destroy(); return null; }
  const aceito = crypto.createHash('sha1')
    .update(chave + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + aceito + '\r\n\r\n');
  socket.setNoDelay(true);
  return new Conexao(socket);
}

class Conexao {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragmentos = [];
    this.aberta = true;
    this.sala = null;
    this.papel = null; // 'host' | 'guest'
    this.ultimoSinal = Date.now();
    socket.on('data', d => this.receber(d));
    socket.on('close', () => this.fechar());
    socket.on('error', () => this.fechar());
  }
  enviar(obj) {
    if (!this.aberta) return;
    const dados = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj));
    let cabecalho;
    if (dados.length < 126) {
      cabecalho = Buffer.from([0x81, dados.length]);
    } else if (dados.length < 65536) {
      cabecalho = Buffer.alloc(4);
      cabecalho[0] = 0x81; cabecalho[1] = 126;
      cabecalho.writeUInt16BE(dados.length, 2);
    } else {
      cabecalho = Buffer.alloc(10);
      cabecalho[0] = 0x81; cabecalho[1] = 127;
      cabecalho.writeBigUInt64BE(BigInt(dados.length), 2);
    }
    try { this.socket.write(Buffer.concat([cabecalho, dados])); } catch (e) { this.fechar(); }
  }
  pong() {
    try { this.socket.write(Buffer.from([0x8a, 0])); } catch (e) { this.fechar(); }
  }
  receber(d) {
    this.ultimoSinal = Date.now();
    this.buffer = Buffer.concat([this.buffer, d]);
    while (true) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0], b1 = this.buffer[1];
      const fin = !!(b0 & 0x80), opcode = b0 & 0x0f;
      const mascarado = !!(b1 & 0x80);
      let tamanho = b1 & 0x7f, pos = 2;
      if (tamanho === 126) {
        if (this.buffer.length < pos + 2) return;
        tamanho = this.buffer.readUInt16BE(pos); pos += 2;
      } else if (tamanho === 127) {
        if (this.buffer.length < pos + 8) return;
        tamanho = Number(this.buffer.readBigUInt64BE(pos)); pos += 8;
      }
      if (tamanho > MAX_MSG) { this.fechar(); return; }
      let mascara = null;
      if (mascarado) {
        if (this.buffer.length < pos + 4) return;
        mascara = this.buffer.subarray(pos, pos + 4); pos += 4;
      }
      if (this.buffer.length < pos + tamanho) return;
      let carga = Buffer.from(this.buffer.subarray(pos, pos + tamanho));
      this.buffer = this.buffer.subarray(pos + tamanho);
      if (mascara) for (let i = 0; i < carga.length; i++) carga[i] ^= mascara[i % 4];
      if (opcode === 0x9) { this.pong(); continue; }        // ping
      if (opcode === 0x8) { this.fechar(); return; }        // close
      if (opcode === 0x1 || opcode === 0x0) {               // texto / continuação
        this.fragmentos.push(carga);
        if (fin) {
          const texto = Buffer.concat(this.fragmentos).toString('utf8');
          this.fragmentos = [];
          tratarMensagem(this, texto);
        }
      }
    }
  }
  fechar() {
    if (!this.aberta) return;
    this.aberta = false;
    try { this.socket.destroy(); } catch (e) {}
    sairDaSala(this);
  }
}

// ---------- salas ----------
function parceiroDe(conexao) {
  if (!conexao.sala) return null;
  return conexao.papel === 'host' ? conexao.sala.guest : conexao.sala.host;
}
function atualizarPrazoDaSala(sala) {
  const ausencias = [];
  if (sala.hostToken && !sala.host && sala.hostAusenteDesde) ausencias.push(sala.hostAusenteDesde);
  if (sala.guestToken && !sala.guest && sala.guestAusenteDesde) ausencias.push(sala.guestAusenteDesde);
  sala.expiraEm = ausencias.length ? Math.min(...ausencias) + TEMPO_GUARDAR_SALA : null;
}
function sairDaSala(conexao, definitivo = false) {
  const sala = conexao.sala;
  if (!sala) return;
  const papel = conexao.papel;
  const parceiro = parceiroDe(conexao);
  conexao.sala = null; conexao.papel = null;
  sala.ultimaAtividade = Date.now();

  if (!definitivo) {
    // Queda de conexão / app fechado / ida ao WhatsApp: NÃO apaga a sala.
    // O lugar continua reservado pro mesmo jogador voltar com o token.
    if (papel === 'host') { sala.host = null; sala.hostAusenteDesde = Date.now(); }
    else { sala.guest = null; sala.guestAusenteDesde = Date.now(); }
    atualizarPrazoDaSala(sala);
    if (parceiro && parceiro.aberta) parceiro.enviar({ t: 'parceiro-desconectou', papel });
    return;
  }

  if (papel === 'host') {
    // Host saiu de propósito: fecha a sala e avisa o parceiro.
    if (parceiro && parceiro.aberta) {
      parceiro.sala = null; parceiro.papel = null;
      parceiro.enviar({ t: 'sala-fechada' });
    }
    salas.delete(sala.codigo);
    return;
  }
  // Guest saiu de propósito: libera o lugar pra outra pessoa entrar.
  sala.guest = null; sala.guestToken = null; sala.guestAusenteDesde = null;
  atualizarPrazoDaSala(sala);
  if (parceiro && parceiro.aberta) parceiro.enviar({ t: 'parceiro-saiu' });
  if (!sala.host && !sala.hostToken) salas.delete(sala.codigo);
}

function tratarMensagem(conexao, texto) {
  let msg;
  try { msg = JSON.parse(texto); } catch (e) { return; }
  if (!msg || typeof msg.t !== 'string') return;

  if (msg.t === 'criar') {
    sairDaSala(conexao, true);
    const sala = { codigo: novoCodigo(), host: conexao, guest: null,
      hostToken: novoToken(), guestToken: null,
      hostAusenteDesde: null, guestAusenteDesde: null, expiraEm: null,
      criadaEm: Date.now(), ultimaAtividade: Date.now() };
    salas.set(sala.codigo, sala);
    conexao.sala = sala; conexao.papel = 'host';
    conexao.enviar({ t: 'sala-criada', codigo: sala.codigo, papel: 'host',
      token: sala.hostToken, parceiroPresente: false });
    return;
  }
  if (msg.t === 'reconectar') {
    const codigo = String(msg.codigo || '').toUpperCase().trim();
    const papel = msg.papel === 'guest' ? 'guest' : 'host';
    const sala = salas.get(codigo);
    const tokenEsperado = sala && (papel === 'host' ? sala.hostToken : sala.guestToken);
    if (!sala || !tokenEsperado || String(msg.token || '') !== tokenEsperado ||
        (sala.expiraEm && Date.now() > sala.expiraEm)) {
      if (sala && sala.expiraEm && Date.now() > sala.expiraEm) salas.delete(codigo);
      conexao.enviar({ t: 'erro', codigoErro: 'sala-expirada',
        erro: 'Essa sala expirou. Cria outra sala ou entra com um código novo.' });
      return;
    }
    sairDaSala(conexao, true);
    const antiga = papel === 'host' ? sala.host : sala.guest;
    if (antiga && antiga !== conexao) {
      // A página antiga ainda estava aberta (ex.: voltou do WhatsApp e
      // recarregou): a conexão nova assume o mesmo lugar.
      antiga.sala = null; antiga.papel = null; antiga.fechar();
    }
    if (papel === 'host') { sala.host = conexao; sala.hostAusenteDesde = null; }
    else { sala.guest = conexao; sala.guestAusenteDesde = null; }
    conexao.sala = sala; conexao.papel = papel;
    sala.ultimaAtividade = Date.now();
    atualizarPrazoDaSala(sala);
    const parceiro = parceiroDe(conexao);
    conexao.enviar({ t: 'reconectou', codigo: sala.codigo, papel,
      token: tokenEsperado, parceiroPresente: !!(parceiro && parceiro.aberta) });
    if (parceiro && parceiro.aberta) parceiro.enviar({ t: 'parceiro-reconectou', papel });
    return;
  }
  if (msg.t === 'entrar') {
    const codigo = String(msg.codigo || '').toUpperCase().trim();
    const sala = salas.get(codigo);
    if (!sala || (sala.expiraEm && Date.now() > sala.expiraEm)) {
      if (sala) salas.delete(codigo);
      conexao.enviar({ t: 'erro', erro: 'Sala não encontrada. Confira o código.' });
      return;
    }
    if (sala.guest || sala.guestToken) {
      conexao.enviar({ t: 'erro', erro: 'Essa sala já tem 2 jogadores.' });
      return;
    }
    sairDaSala(conexao, true);
    sala.guest = conexao;
    sala.guestToken = novoToken();
    sala.guestAusenteDesde = null;
    sala.ultimaAtividade = Date.now();
    atualizarPrazoDaSala(sala);
    conexao.sala = sala; conexao.papel = 'guest';
    conexao.enviar({ t: 'entrou', codigo: sala.codigo, papel: 'guest',
      token: sala.guestToken, parceiroPresente: !!(sala.host && sala.host.aberta) });
    if (sala.host && sala.host.aberta) sala.host.enviar({ t: 'parceiro-entrou' });
    return;
  }
  if (msg.t === 'sair') { sairDaSala(conexao, true); return; }
  if (msg.t === 'ping') { conexao.enviar({ t: 'pong' }); return; }

  // qualquer outra mensagem: repassa pro parceiro (relay puro)
  const parceiro = parceiroDe(conexao);
  if (conexao.sala) conexao.sala.ultimaAtividade = Date.now();
  if (parceiro && parceiro.aberta) {
    msg.de = conexao.papel;
    parceiro.enviar(msg);
  }
}

// ---------- HTTP (saúde + página simples) ----------
const servidor = http.createServer((req, res) => {
  const rota = (req.url || '/').split('?')[0];
  if (rota === '/saude') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify({ ok: true, salas: salas.size }));
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html lang="pt-BR"><meta charset="utf-8">' +
    '<title>Teletropa — co-op</title>' +
    '<body style="font-family:sans-serif;background:#14102e;color:#ffe9b0;' +
    'display:grid;place-items:center;height:100vh;margin:0;text-align:center">' +
    '<div><h1>🚀 TELETROPA</h1><p>Servidor do co-op online no ar. ' +
    'Abra o jogo e toque em <b>CO-OP ONLINE</b>.</p>' +
    '<p>um jogo de @icarolex</p></div></body></html>');
});

servidor.on('upgrade', (req, socket) => {
  if ((req.url || '').split('?')[0] !== '/coop') { socket.destroy(); return; }
  aceitarUpgrade(req, socket);
});

// limpa salas paradas e conexões mortas
setInterval(() => {
  const agora = Date.now();
  for (const [codigo, sala] of salas) {
    if ((sala.expiraEm && agora > sala.expiraEm) ||
        agora - sala.ultimaAtividade > 2 * 3600 * 1000) {
      if (sala.host) sala.host.fechar();
      if (sala.guest) sala.guest.fechar();
      salas.delete(codigo);
    }
  }
}, 60 * 1000);

servidor.listen(PORT, () =>
  console.log(`Teletropa co-op (relay) rodando na porta ${PORT}`));
