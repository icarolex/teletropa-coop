# Teletropa — servidor do co-op online

Relay leve (Node puro, zero dependências) que cria salas com código de
5 letras e repassa as mensagens entre os 2 jogadores. O jogo em si
roda no celular dos dois; quem manda na partida é o anfitrião
(host autoritativo: simula inimigos, chefão e itens e manda o estado
pro parceiro umas 12x por segundo).

## Rodar local
```
npm start          # porta 3000 (ou $PORT)
npm test           # teste do relay com 2 clientes
```

## Publicar no Render (grátis, igual aos outros jogos)
1. Criar um repositório no GitHub (`teletropa-coop`) e subir esta pasta.
2. No Render: **New → Web Service**, conectar o repositório,
   plano **Free**. Build: `npm install` · Start: `npm start`
   (o `render.yaml` já traz isso).
3. O Render dá um endereço tipo `https://teletropa-coop.onrender.com`.
   O jogo já aponta pra esse endereço por padrão
   (`COOP_SERVIDOR` no `index.html`); se o nome sair diferente,
   é só trocar essa linha.

Obs.: no plano free o servidor dorme após ~15 min sem uso e demora
~40s–1min pra acordar na primeira conexão — a tela do co-op avisa
"acordando o servidor..." enquanto isso.

Um jogo de @icarolex.
