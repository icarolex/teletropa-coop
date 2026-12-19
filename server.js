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
function sairDaSala(conexao) {
  const sala = conexao.sala;
  if (!sala) return;
  const parceiro = parceiroDe(conexao);
  if (conexao.papel === 'host') sala.host = null; else sala.guest = null;
  conexao.sala = null; conexao.papel = null;
  if (parceiro && parceiro.aberta) parceiro.enviar({ t: 'parceiro-saiu' });
  if (!sala.host && !sala.guest) salas.delete(sala.codigo);
  else sala.ultimaAtividade = Date.now();
}

function tratarMensagem(conexao, texto) {
  let msg;
  try { msg = JSON.parse(texto); } catch (e) { return; }
  if (!msg || typeof msg.t !== 'string') return;

  if (msg.t === 'criar') {
    sairDaSala(conexao);
    const sala = { codigo: novoCodigo(), host: conexao, guest: null,
      criadaEm: Date.now(), ultimaAtividade: Date.now() };
    salas.set(sala.codigo, sala);
    conexao.sala = sala; conexao.papel = 'host';
    conexao.enviar({ t: 'sala-criada', codigo: sala.codigo, papel: 'host' });
    return;
  }
  if (msg.t === 'entrar') {
    const codigo = String(msg.codigo || '').toUpperCase().trim();
    const sala = salas.get(codigo);
    if (!sala || !sala.host) {
      conexao.enviar({ t: 'erro', erro: 'Sala não encontrada. Confira o código.' });
      return;
    }
    if (sala.guest) {
      conexao.enviar({ t: 'erro', erro: 'Essa sala já tem 2 jogadores.' });
      return;
    }
    sairDaSala(conexao);
    sala.guest = conexao;
    sala.ultimaAtividade = Date.now();
    conexao.sala = sala; conexao.papel = 'guest';
    conexao.enviar({ t: 'entrou', codigo: sala.codigo, papel: 'guest' });
    sala.host.enviar({ t: 'parceiro-entrou' });
    return;
  }
  if (msg.t === 'sair') { sairDaSala(conexao); return; }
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
    if (agora - sala.ultimaAtividade > 2 * 3600 * 1000) {
      if (sala.host) sala.host.fechar();
      if (sala.guest) sala.guest.fechar();
      salas.delete(codigo);
    }
  }
}, 60 * 1000);

servidor.listen(PORT, () =>
  console.log(`Teletropa co-op (relay) rodando na porta ${PORT}`));
