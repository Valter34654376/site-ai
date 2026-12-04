# Central de WhatsApp do Solar Opará

O painel usa `/whatsapp` com a sessão existente e acesso de administrador. O Caddy
encaminha `/api/whatsapp/*` ao serviço privado `solar-opara-whatsapp` na Railway.
O serviço recebe apenas eventos da conexão e confirmações de envio. Ele usa
Baileys 7 e Node.js 24, com uma réplica e volume em `/data`.

## Configuração

- `WA_DATA_PATH=/data`, com volume persistente montado nesse caminho.
- `WA_STORAGE_KEY`, chave aleatória de 32 bytes em hexadecimal. Guarde-a no
  ambiente de segredos da Railway. A chave precisa acompanhar os backups do
  volume, armazenada separadamente.
- `WA_INTERNAL_TOKEN`, outro valor aleatório de 32 bytes em hexadecimal, para
  chamadas de serviços confiáveis na rede privada.
- `PANEL_ORIGIN`, domínio HTTPS do painel. `SUPABASE_URL` e
  `SUPABASE_PUBLISHABLE_KEY`, do projeto usado na autenticação do painel.
- `PORT=8080`. Verificação de saúde em `GET /health`.
- `WA_TEST_NUMBER`, número exclusivo autorizado, com DDI e DDD, somente dígitos.
  Sem essa variável, o serviço bloqueia vinculações e envios. O modo inicial
  aceita uma sessão ativa e somente envio para o próprio número autorizado.

Em **WhatsApp**, crie uma conexão, clique em **Gerar QR Code** e, no aparelho
autorizado, abra **Aparelhos conectados** e escolha **Conectar um aparelho**.
Depois da confirmação, cadastre o próprio número como destinatário e use
**Adicionar à fila**. Acompanhe o status no histórico e confirme a chegada no
aparelho. Para testar persistência, reinicie apenas o serviço de WhatsApp na
Railway e aguarde a reconexão automática. Códigos expiram e são renovados durante
a janela de vinculação. Ao desconectar sem acesso ao WhatsApp, remova também o
dispositivo na lista de aparelhos conectados do telefone.

## Serviço interno para integrações futuras

`POST http://solar-opara-whatsapp.railway.internal:8080/internal/messages` aceita
`Authorization: Bearer <WA_INTERNAL_TOKEN>` e JSON com `connectionId`,
`recipientId`, `requestKey` (UUIDs) e `text` (até 500 caracteres). O retorno 202
indica registro na fila; use a mesma chave para reenviar uma solicitação que
ficou sem resposta. O serviço também bloqueia repetições de conteúdo por cinco
minutos. A fila usa um intervalo mínimo de 15 segundos por conexão e até 20
tentativas por hora. Um envio interrompido fica com resultado incerto para
conferência humana.

## Manutenção

`npm ci` e `npm test` verificam o armazenamento e a fila localmente. Sessões e
conteúdos pendentes são criptografados com AES-256-GCM. O serviço descarta o
texto após processar a fila e mantém metadados no histórico. Pare o serviço antes
de restaurar um backup do volume. Baileys usa um protocolo não oficial, sujeito
a alterações, interrupções e restrições impostas pelo WhatsApp.

## Avisos do painel

A migração `whatsapp_activity_outbox` registra contratos novos, pagamentos
confirmados e aprovações de solicitações de evento. Ela começa a capturar
eventos quando o hash SHA-256 da chave do despachante é instalado em
`solar_wa_activity.config`. O serviço usa a mesma chave aleatória em
`WA_NOTIFY_TOKEN` e o número exclusivo autorizado em `WA_NOTIFY_TARGET`.
O destino precisa coincidir com o número da sessão validada.

Os eventos esperam no Supabase enquanto a central está desconectada. Ao
transferir cada aviso para a fila local, o serviço usa o ID do evento como
chave de idempotência e elimina o conteúdo do evento no Supabase. Confira
aceite e entrega no histórico da central. O modelo de mensagem fica em
`notifications.js`.
