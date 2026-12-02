# a10s-auth-local-zap

Agente local do A10s responsável por criar a sessão WhatsApp com Baileys, manter uma cópia persistente das credenciais e keys e sincronizá-las com a Nina Bot no Hostless.

- O primeiro pareamento acontece no próprio A10s, pelo QR Code exibido no terminal.
- O Baileys local é encerrado depois que o WhatsApp conecta.
- Só depois do encerramento local o agente conecta ao Hostless e envia o snapshot completo.
- O Hostless assume a sessão e mantém a conexão WhatsApp ativa.
- Alterações de credenciais e keys feitas no Hostless são sincronizadas de volta para o A10s.
- O estado persistente fica em `data/auth-state.json`.
- O agente não importa mais uma sessão antiga de `data/auth/`; uma sessão nova é inicializada quando não há credenciais no estado local.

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
2. O Baileys será iniciado localmente no A10s.
3. Escaneie o QR Code exibido no terminal usando WhatsApp > Aparelhos conectados.
4. Aguarde a mensagem informando que o WhatsApp conectou e que a sessão local foi encerrada.
5. O agente então conecta ao Hostless, envia `creds` e `keys`, e aguarda a confirmação `storage:ready`.
6. Depois da sincronização, o Hostless assume a conexão WhatsApp.

Não inicie manualmente outro Baileys usando a mesma sessão durante a transferência. O agente encerra a conexão local antes de entregar o snapshot ao Hostless.

## Reinicializações

Se `auth-state.json` já tiver `creds.registered: true`, o agente não solicita outro QR. Ele envia a sessão existente diretamente ao Hostless.

Se o pareamento ainda não foi concluído, o agente retoma o Baileys local usando as credenciais salvas e exibe o QR atualizado quando necessário.

## Armazenamento local

```text
data/
└── auth-state.json
```

O estado contém:

- `creds`: credenciais Baileys serializadas com `BufferJSON`.
- `keys`: grupos de keys Baileys serializados com `BufferJSON`.
- `revision`: revisão usada pelo protocolo de sincronização.

As gravações são serializadas e atômicas, usando arquivo temporário e rename. O arquivo recebe permissão restrita `0600`.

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
