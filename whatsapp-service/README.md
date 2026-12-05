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
- `WA_SENDER_NUMBER`, número autorizado a parear como remetente, com DDI e DDD.
  O serviço aceita uma sessão ativa. Instalações anteriores usam `WA_TEST_NUMBER`
  como remetente quando `WA_SENDER_NUMBER` está ausente.
- `WA_SENDER_LABEL`, nome opcional da conexão que o serviço cadastra na central.
- `WA_NOTIFY_TARGET`, destinatário usado para iniciar a lista, com DDI e DDD.
  Uma seleção anterior no painel tem prioridade na migração. A lista persiste
  no volume e pode ser alterada por administradores.

Em **WhatsApp**, crie uma conexão, clique em **Gerar QR Code** e, no aparelho
autorizado, abra **Aparelhos conectados** e escolha **Conectar um aparelho**.
Em **Lista de transmissão**, adicione o número com DDI e DDD de cada contato
autorizado. A inclusão é única por telefone e o contato recebe a mensagem no
WhatsApp. A remoção cancela os envios pendentes para aquele número. Em **Envio
de teste**, escolha um integrante da lista, use **Adicionar à fila** e confira a
chegada no aparelho. Para testar
persistência, reinicie apenas o serviço de WhatsApp na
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
confirmados e aprovações de solicitações de evento. A migração
`whatsapp_cancellation_notices` também registra contratos e reservas cancelados,
solicitações recusadas e pagamentos estornados. O painel grava o motivo no
cancelamento ou na recusa. Os estornos usam a informação do lançamento.
A fila começa a capturar
eventos quando o hash SHA-256 da chave do despachante é instalado em
`solar_wa_activity.config`. O serviço usa a mesma chave aleatória em
`WA_NOTIFY_TOKEN`. O serviço recebe os avisos do painel e prepara um envio
individual do remetente verificado para cada número na lista de transmissão.

Os eventos esperam no Supabase enquanto o serviço está indisponível. Cada ID
de evento é registrado uma vez no volume junto com os envios para a lista no
momento da transferência. O Supabase descarta o conteúdo após a confirmação.
O serviço aguarda a conexão do remetente antes de liberar a fila. Os avisos
automáticos incluem a marca do site público e o texto da ocorrência na legenda.
Confira aceite e entrega no histórico da central. O modelo de mensagem fica em
`notifications.js`.
