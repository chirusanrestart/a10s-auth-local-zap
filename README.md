# A10s Auth Local Zap

Agente de armazenamento local de autenticação e chaves do Baileys para o A10s.

Este repositório contém somente o agente que mantém os arquivos JSON de autenticação persistidos no A10s e sincroniza esses arquivos com o servidor por WebSocket.

## O que este projeto faz

- Mantém `creds.json` e os arquivos JSON das chaves em `AUTH_DIR`.
- Conecta-se ao servidor usando WebSocket de saída.
- Envia um snapshot completo quando solicitado pelo servidor.
- Recebe lotes de alterações e persiste os arquivos localmente.
- Usa gravação atômica e um journal para recuperar lotes interrompidos.

## O que este projeto NÃO faz

- Não executa Baileys.
- Não conecta ao WhatsApp.
- Não recebe nem descriptografa mensagens.
- Não executa comandos do bot.
- Não hospeda o servidor WebSocket nem a página de login.
- Não usa SQLite, Turso ou banco de dados externo.

O Baileys e a lógica do WhatsApp pertencem exclusivamente ao servidor da Nina Bot. Este agente apenas armazena e sincroniza os dados de autenticação.

## Requisitos

- Node.js 20 ou superior.

As únicas dependências de runtime são `dotenv` e `ws`. Baileys não é dependência deste projeto.

## Instalação no A10s

```bash
npm install
cp .env.example .env
```

Configure o arquivo `.env`:

- `WS_URL`: endpoint WebSocket do servidor, por padrão `wss://nina-bot.hostless.app/storage`.
- `A10S_TOKEN`: segredo compartilhado com o servidor.
- `AUTH_DIR`: diretório persistente dos arquivos de autenticação.
- `RECONNECT_DELAY_MS`: intervalo entre tentativas de reconexão.

Inicie o agente:

```bash
npm start
```

O comando `npm start` executa somente `src/a10s-agent.js`.

## Estrutura dos dados

```text
auth-data/
├── creds.json
├── pending-batch.json
└── keys/
    └── <tipo>/
        └── <id-codificado>.json
```

O arquivo `pending-batch.json` é temporário e usado para recuperação de gravações interrompidas.

## Segurança

Os arquivos de autenticação contêm material privado de sessão. Não publique `.env`, `auth-data/`, QR codes ou snapshots de autenticação. Use `wss://` e um token forte, aleatório e idêntico nos dois lados da conexão.
