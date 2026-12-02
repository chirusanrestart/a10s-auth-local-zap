# a10s-auth-local-zap

Agente local do A10s responsável exclusivamente por manter uma cópia persistente das credenciais e keys da Nina Bot.

- Não inicia Baileys.
- Não conecta ao WhatsApp.
- Não executa comandos.
- Inicia uma conexão WebSocket de saída para o Hostless.
- Persiste o estado local em `data/auth-state.json`, no armazenamento do Termux.
- Na primeira inicialização com o estado vazio, importa `creds.json` e os arquivos de keys de `data/auth/` para `data/auth-state.json`.
- A importação não apaga nem modifica a pasta original `data/auth/`; um estado local já preenchido não é sobrescrito.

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

## Sincronização

1. O A10s conecta ao WebSocket da Nina.
2. Envia `auth` com o token, o identificador do agente e a versão do protocolo.
3. Após receber `auth:ok`, envia `storage:snapshot` com a revisão, credenciais e keys locais.
4. A Nina restaura esse snapshot em RAM e responde `storage:ready`.
5. Quando a Nina envia `storage:patch`, o A10s aplica as alterações, grava o estado local e responde `storage:ack`.
6. A Nina só considera a sincronização confirmada depois do ACK.

Exemplo da autenticação enviada pelo agente:

```json
{
  "type": "auth",
  "token": "TOKEN_COMPARTILHADO",
  "client": "a10s-auth-local-zap",
  "protocol": 1
}
```

O token é enviado somente pelo WebSocket WSS e nunca é gravado no arquivo de estado.

## Armazenamento local

```text
data/
├── auth/                 # sessão Baileys original, importada sem alteração
│   ├── creds.json
│   └── <tipo>-<id>.json
└── auth-state.json        # estado usado na sincronização
```

Formato lógico:

```json
{
  "version": 1,
  "revision": 0,
  "creds": {},
  "keys": {
    "pre-key": {},
    "session": {}
  }
}
```

As gravações são serializadas e atômicas, usando arquivo temporário e rename. O arquivo recebe permissão restrita `0600`.

## Segurança

- Use WSS fora de testes locais.
- Use um token aleatório forte, igual nos dois lados.
- Nunca faça commit do `.env` ou de `data/`.
- Não registre tokens, credenciais ou conteúdo das keys nos logs.
- A cópia ativa no Hostless existe somente na RAM; a cópia persistente fica no A10s.
