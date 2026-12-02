# a10s-auth-local-zap

Agente local do A10s responsável por criar a sessão WhatsApp com Baileys, manter uma cópia persistente das credenciais e keys e sincronizá-las com a Nina Bot no Hostless.

- O primeiro pareamento acontece no próprio A10s por **código numérico**, sem QR Code.
- O agente solicita o número do WhatsApp no terminal do Termux.
- O código numérico é exibido no próprio terminal para ser digitado no WhatsApp.
- Depois que o pareamento termina, o Baileys local é encerrado e o agente transfere o snapshot para o Hostless.
- O Hostless assume a sessão e mantém a conexão WhatsApp ativa.
- Alterações de credenciais e keys feitas no Hostless são sincronizadas de volta para o A10s.
- O estado persistente fica em `data/auth-state.json`.

## Instalação no A10s

Requisitos: Node.js 20 ou superior.

```bash
git clone https://github.com/chirusanrestart/a10s-auth-local-zap.git
cd a10s-auth-local-zap
npm install
cp .env.example .env
nano .env
npm start
```

Configure `WS_URL=wss://nina-bot.hostless.app/a10s` e o mesmo `A10S_TOKEN` configurado no Hostless.

## Primeiro pareamento

1. Inicie o agente com `npm start`.
2. Quando solicitado, digite o número do WhatsApp com código do país, somente números. Exemplo de formato: `55DDDNUMERO`.
3. O agente solicita ao Baileys um código numérico e o exibe no terminal.
4. No celular, abra WhatsApp > Aparelhos conectados > Conectar com número de telefone e informe o código.
5. Aguarde a mensagem de conexão e transferência da sessão.
6. O agente conecta ao Hostless, envia `creds` e `keys`, e aguarda `storage:ready`.

O número é lido localmente pelo Termux e não é enviado ao Hostless pelo agente.

## Reinicializações

Se `auth-state.json` já tiver `creds.registered: true`, o agente não solicita outro número nem novo código. Ele envia a sessão existente diretamente ao Hostless.

Se o pareamento não tiver sido concluído, o agente solicita novamente o número e gera um novo código.

## Armazenamento local

```text
data/
└── auth-state.json
```

O estado contém `creds`, `keys` e `revision`. As gravações são serializadas e atômicas, usando arquivo temporário e rename. O arquivo recebe permissão restrita `0600`.

## Sincronização

1. O A10s autentica no WebSocket com o token compartilhado.
2. Envia `storage:snapshot` com a revisão, credenciais e keys.
3. A Nina restaura o snapshot em RAM e inicia o Baileys no Hostless.
4. A Nina responde `storage:ready`.
5. Quando a Nina envia `storage:patch`, o A10s aplica as alterações, grava o estado local e responde `storage:ack`.

## Segurança

- Use WSS fora de testes locais.
- Use um token aleatório forte, igual nos dois lados.
- Nunca faça commit do `.env` ou de `data/`.
- Não registre tokens, credenciais ou conteúdo das keys nos logs.
- A cópia persistente fica no A10s; a cópia ativa do Hostless existe em RAM.
