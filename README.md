# a10s-auth-local-zap

Agente local do A10s responsável exclusivamente por persistir o estado de autenticação enviado pelo servidor da Nina.

- Não inicia Baileys.
- Não conecta ao WhatsApp.
- Não guarda o token no repositório.
- Abre uma conexão WebSocket **de saída** para o servidor da Nina, funcionando mesmo atrás de NAT.
- Mantém o estado em `data/auth-state.json`, no armazenamento persistente do Termux.

## Requisitos

- Node.js 20 ou superior
- npm

## Instalação no A10s

```bash
git clone https://github.com/chirusanrestart/a10s-auth-local-zap.git
cd a10s-auth-local-zap
npm install
cp .env.example .env
nano .env
npm start
```

Preencha `A10S_TOKEN` com o mesmo segredo configurado no servidor da Nina. `WS_URL` deve apontar para o endpoint WebSocket do servidor.

## Estado persistido

```text
data/
└── auth-state.json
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

O agente grava de forma atômica usando arquivo temporário e rename. O arquivo local recebe permissão restrita `0600`.

## Protocolo WebSocket v1

A conexão é iniciada pelo A10s:

1. A10s conecta em `WS_URL` usando WSS.
2. A10s envia `{ "type": "auth", "token": "...", "client": "a10s-auth-local-zap", "protocol": 1 }`.
3. Nina valida o token e responde `{ "type": "auth:ok" }` ou `{ "type": "auth:error" }`.
4. Após `auth:ok`, A10s envia `storage:snapshot` com o estado persistido.
5. Nina responde `storage:ready` com a revisão sincronizada.
6. Para persistir diferenças, Nina envia `storage:patch` com um ID único, revisão e alterações.
7. A10s persiste as alterações e responde `storage:ack`.

### Alterações aceitas

Substituir as credenciais:

```json
{ "op": "set", "scope": "creds", "value": {} }
```

Adicionar/atualizar uma key:

```json
{ "op": "set", "scope": "keys", "type": "session", "id": "IDENTIFIER", "value": {} }
```

Remover uma key:

```json
{ "op": "delete", "scope": "keys", "type": "session", "id": "IDENTIFIER" }
```

Uma mensagem `storage:patch` contém `changes`, `id` e `revision`. O servidor deve considerar a alteração concluída somente após receber `storage:ack`.

O servidor da Nina mantém o estado ativo em RAM e envia somente as diferenças após a sincronização inicial. Na inicialização, ele recebe o snapshot do A10s para restaurar as credenciais e as keys.

## Segurança

- Use somente `wss://` fora de testes locais.
- Use um token aleatório forte e mantenha-o em variável de ambiente nos dois lados.
- Nunca faça commit do `.env` ou de `data/`.
- Não registre tokens, credenciais ou conteúdo das keys nos logs.

## Limite desta etapa

Este repositório implementa somente o agente e a persistência local. O endpoint `/storage`, a validação de `A10S_TOKEN`, o gerenciamento do estado em RAM e a geração dos patches pertencem ao servidor da Nina e precisam implementar o mesmo protocolo v1.
