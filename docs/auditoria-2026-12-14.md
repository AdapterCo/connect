# Auditoria AdapterConnect — 14/12/2026

Escopo: equipe (cadastro, exclusão, limites), conexões WhatsApp, rodízio, agendador,
logs/disco, permissões. Feita lendo o código do master (commit 7a476bb).
Não verificado: banco de produção e WhatsApp real.

Status: **corrigido** = já no master · **aberto** = falta corrigir · **decidir** = depende de você.

## Crítico

### 1. Excluir um vendedor pode transformar o chip dele em número da loja — corrigido
- Onde: `src/controllers/userController.js` (deleteUser) + `prisma/schema.prisma` (Instance.user `onDelete: SetNull`).
- Quando o vendedor não tem histórico, o cadastro é apagado de verdade e a conexão dele fica sem dono (`user_id = null`).
  Para o sistema, conexão sem dono é **número da loja**: a IA passa a responder os contatos daquele chip e os clientes
  dele entram no rodízio da loja.
- Correção proposta: ao excluir ou arquivar, desconectar o chip do vendedor e deixá-lo bloqueado (ou exigir que o
  gestor reatribua/exclua o chip antes).

### 2. Nenhum aviso quando um número de WhatsApp cai — corrigido
- Onde: `src/services/whatsappService.js` (tratamento de `connection.close`).
- Quando a conexão cai ou é deslogada, só muda o status na tela. Ninguém é avisado (push, e-mail ou WhatsApp).
  Foi o que aconteceu no dia 21: o número ficou fora por dias sem ninguém saber.
- Correção proposta: avisar admin/supervisor (push + e-mail) quando um número da loja ficar desconectado por
  mais de alguns minutos ou for deslogado.

### 3. Excluir uma conexão apaga todas as conversas daquele número — corrigido (conexão com conversas é arquivada)
- Onde: `prisma/schema.prisma` (Chat.instance `onDelete: Cascade`), `src/controllers/instanceController.js`.
- A exclusão de conversas é bloqueada em todo o sistema, mas excluir a conexão apaga em cascata todas as conversas,
  mensagens e cards do número. O aviso na tela é só "Tem certeza que deseja excluir esta conexão?".
- Correção proposta: impedir exclusão de conexão com conversas (apenas desconectar), ou arquivar em vez de apagar,
  e deixar o aviso explícito.

### 4. Risco de o disco encher de novo — corrigido
- Onde: `docker-compose.yml`, `server.js`, `src/services/retentionService.js`.
- Os logs do container não têm rotação (sem `logging: max-size`), então crescem sem limite.
- A limpeza de retenção está desligada por padrão (`RETENTION_ENABLED=false`) e, mesmo ligada, só roda depois de 24h
  de servidor sem reiniciar; como cada deploy reinicia, na prática quase nunca roda.
- Correção proposta: rotação de logs no compose (ex.: 10 MB × 3 arquivos), rodar a limpeza também no boot.

## Alto

### 5. Erro ao excluir funcionário não aparece na tela — corrigido
- Onde: `frontend/src/pages/Team.tsx` (handleDelete), `frontend/src/pages/WhatsApp.tsx` (excluir, desconectar, vincular).
- Se o servidor recusa ou falha, a tela não mostra nada e o funcionário continua na lista. O servidor também não
  registra o motivo no log, então não dá para descobrir a causa depois.
- Correção proposta: mostrar a mensagem de erro e registrar o código do erro no log do servidor.

### 6. Contador da equipe somava funcionários removidos — corrigido (7a476bb)
- O medidor "Usuários X/Y" e a lista da equipe no dashboard contavam os removidos com histórico.

### 7. Vendedor removido com histórico continua com o chip ligado — corrigido
- O cadastro é arquivado, mas a conexão dele continua conectada, ocupando vaga do limite de conexões, e as conversas
  do chip ficam sem um dono visível.
- Correção: a mesma do item 1.

### 8. Log do painel guarda só as últimas 100 entradas — aberto
- Onde: `src/models/Log.js`.
- Cada resposta da IA gera uma entrada ("Resposta de IA enviada…"). Num dia movimentado, as 100 vagas enchem em
  minutos e somem registros importantes (quem desligou a IA, quem excluiu um funcionário, quedas de conexão).
- Correção proposta: parar de registrar cada resposta da IA no log do painel e aumentar o limite.

### 9. Rodízio funciona 24h — corrigido (fila até as 9h)
- Os vendedores ficam "online" até saírem manualmente. Um lead encaminhado de madrugada (por pedido do cliente à IA)
  gira entre os vendedores a cada 60 segundos com notificação, a noite toda. O ranking negativo já ignora esse
  horário, mas as notificações não.
- Opção: fora do horário da loja, o lead fica na fila e só é oferecido às 9h.

## Médio

### 10. API aceita usuário removido em transferência de conversa e vínculo de chip — corrigido
- `chatController.assignChat` e `Instance.validateUser` não filtram `role: 'removed'`. A tela não oferece removidos,
  mas a API aceita.

### 11. Supervisor consegue mudar setor e status de administradores — aberto
- `userController.updateSector` e `updateAttendantStatus` não têm a mesma trava que telefone e e-mail têm.

### 12. Telefone some da lista da equipe após qualquer atualização — aberto
- O evento em tempo real `users_updated` não leva o telefone; o gestor vê a coluna vazia até recarregar a página.

### 13. Dois funcionários podem ter o mesmo telefone — aberto
- O telefone identifica o vendedor no WhatsApp (aceite de leads). Telefones repetidos podem confundir quem aceitou.

### 14. Relatório de consumo de IA foi perdido — aberto
- O trabalho de registro de tokens (AiUsage) se perdeu no incidente do disco cheio. A pasta
  `prisma/migrations/20261114180000_ai_usage/` continua solta e fora do git.

## Ordem sugerida
1, 2, 5 e 4 primeiro (evitam perda de clientes e de dados); depois 3, 8 e 7; o resto em seguida. O item 9 depende
da sua decisão.
