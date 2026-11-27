# Dominó com os Amigos

Dominó multiplayer no navegador: crie uma sala, mande o link (ou o código de 5 letras) e jogue
com até 4 pessoas. Funciona no celular e no computador.

- **Node.js + Express + Socket.io**: o servidor guarda o estado e valida cada jogada
  (nenhum jogador vê a mão do outro).
- **Salas** com código e link de convite (copiar, WhatsApp, compartilhar), bots para
  completar a mesa, chat e reações rápidas.
- **Salas públicas**: a sala é pública por padrão e quem cria pode torná-la privada (ao criar, no lobby ou no menu durante o jogo). A tela inicial mostra as salas públicas ao vivo, com lugares, plateia e placar, e botões para entrar ou assistir. Salas privadas só por link ou código.
- **Plateia**: quem entra com a partida rolando (ou com a mesa cheia, ou clicando "Só assistir") fica assistindo ao vivo, sem ver as pedras de ninguém. Pode conversar no chat, sentar quando vagar um lugar no lobby ou assumir no meio da partida o lugar de quem saiu.
- **Reconexão**: recarregar a página volta para o mesmo lugar. Quem cai por mais de 30s tem a
  vez jogada por um bot até voltar.

## Regras implementadas (dominó brasileiro, duplo-seis)

| | |
|---|---|
| 4 jogadores | duplas (1º e 3º contra 2º e 4º), 7 pedras cada, sem compra |
| 2 ou 3 jogadores | cada um por si, compra no dorme quando não tem pedra |
| Abertura | 1ª rodada: carroça de 6 (ou maior carroça/maior pedra). Depois: quem venceu a rodada |
| Passe | automático quando não há jogada nem dorme |
| Batida | simples 1 · carroça 2 · lá-e-lô 3 · cruzada 4 |
| Jogo travado | 1 ponto para quem (dupla) tiver menos pontos na mão; empate não pontua |
| Partida | até 3, 6, 9 ou 12 pontos (escolha do anfitrião) |

## Rodar localmente

```powershell
npm install
npm start
```

Abra http://localhost:3000. Para testar sozinho, abra outra aba (cada aba é um jogador) ou
adicione bots.

```powershell
npm test
```

Os testes simulam 2000 partidas completas com bots e verificam que as 28 pedras estão sempre
em exatamente um lugar, que a corrente sempre encaixa, a pontuação da batida e a
uniformidade do embaralhamento.

## Deploy no Render

1. Suba esta pasta para um repositório no GitHub.
2. No [dashboard do Render](https://dashboard.render.com/): **New → Blueprint**, escolha o
   repositório. O `render.yaml` já configura tudo (Node, `npm ci`, `npm start`,
   health check em `/healthz`, plano free).
   - Ou **New → Web Service**, com Build Command `npm ci` e Start Command `npm start`.
3. Depois do deploy, compartilhe `https://SEU-SERVICO.onrender.com/?sala=CODIGO`.

Observações do plano free do Render:
- O serviço "dorme" depois de 15 minutos sem acesso; o primeiro acesso depois disso demora
  uns 30-60s para acordar. Enquanto alguém está numa sala, o jogo faz um acesso a cada
  4 minutos para mantê-lo acordado.
- O servidor reinicia a cada deploy (e quando acorda). As salas ficam na memória, mas cada
  jogador recebe uma cópia **criptografada** (AES-256-GCM) do estado da sala; quando o
  primeiro jogador reconecta, a sala e a partida voltam exatamente de onde pararam. A chave
  é a variável `ROOM_SECRET`, que o `render.yaml` gera uma vez no Render. Ninguém consegue
  ler nem alterar as mãos dos outros a partir da cópia.

## Estrutura

```
server.js          salas, Socket.io, bots e timers
src/game.js        regras do dominó (sem dependências, testável)
src/bot.js         jogador automático
public/            cliente (HTML/CSS/JS puro)
test/              testes (node --test)
render.yaml        blueprint do Render
```

Feito seguindo as skills de [awesome-gamedev-agent-skills](https://github.com/gamedev-skills/awesome-gamedev-agent-skills)
(`card-game`, `game-ui-ux`, `game-feel`): pedras com id único em exatamente uma zona,
validação antes de alterar o estado, Fisher-Yates com seed própria, HUD guiado por eventos,
layout responsivo e feedback de jogada (som, animação, vibração), com suporte a
`prefers-reduced-motion`.
