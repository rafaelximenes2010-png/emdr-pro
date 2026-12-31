# ZOEVITA · servidor seguro

Guarda os prontuários fora do aparelho, sem que o servidor consiga lê-los.

## Como protege
- **Criptografia de ponta a ponta.** O app compacta e cifra todos os dados (AES-256-GCM) antes de enviar. A chave do cofre é criada no aparelho e guardada no servidor só "embrulhada" pela senha da psicóloga e pelo código de recuperação. Nem quem administra a Cloudflare lê os dados.
- **Login.** E-mail + senha (a senha nunca sai do aparelho: dela se derivam a chave de login e a chave do cofre, com PBKDF2-SHA256 de 600 mil iterações). Sem aplicativo autenticador, a pedido do Rafael (27/12/2026); as rotas do 2º fator ficam no servidor, desligadas e sem tela.
- **Só a psicóloga abre os prontuários.** A conta criada pelo link de acesso é a da psicóloga responsável, com CRP. Só ela lê e grava o cofre e as cópias; contas de equipe, quando existirem, recebem "acesso negado".
- **Proteções de acesso.** Bloqueio após 5 senhas erradas (espera progressiva até 1 h), limite de tentativas por IP, sessões por aparelho (até 30 dias, encerram após 3 dias sem uso), "Desconectar os outros aparelhos", só o app pode chamar o servidor (CORS), registro de acessos sem conteúdo clínico.
- **Código de recuperação.** Criado junto com a conta (aparece uma vez). Se a senha for esquecida, ele abre o cofre e define uma senha nova; os outros aparelhos são desconectados. **Sem a senha e sem o código, ninguém recupera os dados.**

## Cópias (backup)
- Cada salvamento vira uma versão; as últimas 30 ficam sempre guardadas.
- Todo dia às 03h (Recife) o servidor marca uma cópia do dia (30 dias) e do mês (12 meses).
- Restaurar uma cópia não apaga nada: a versão atual também fica guardada.
- Continua valendo a cópia protegida por senha baixada no aparelho (Personalizar › Cópia de segurança).

## Peças
- `worker.js`: Cloudflare Worker (API em `/api/*`).
- `schema.sql`: tabelas do banco D1.
- `../lib/servidor.js`: parte do app (login, criptografia, envio e conflitos entre aparelhos).
- `teste.mjs`: 31 verificações do servidor (`npx wrangler dev` e depois `node servidor/teste.mjs`).
- `teste-telas.mjs`: 22 verificações das telas em dois aparelhos simulados (computador e celular).

## Variáveis do Worker (Secrets)
`PEPPER` (texto aleatório longo), `TOTP_KEY` (32 bytes em base64), `SETUP_CODE` (convite para criar a conta), `ORIGINS` (endereços do app, separados por vírgula). Banco D1 ligado como `DB`. Gatilho cron `0 6 * * *`.

## Custo
Cabe no plano gratuito da Cloudflare (Workers e D1: 5 GB, 100 mil gravações por dia). Um consultório usa uma fração disso.

## Onde está no ar (31/12/2026, versão 5.10.0 do app)
- Produção: Worker `zoevita-api` (sem endereço workers.dev) + D1 `zoevita`. O Worker `zoevita-web`, que já serve app.zoevita.net.br, repassa `/api/*` para ele pela ligação de serviço `API` (código em `../push/zoevita-web.js`).
- Teste: Worker `zoevita-api-teste` (workers.dev) + D1 `zoevita-teste`, só com dados de demonstração e segredos próprios.
- Link de acesso: `https://app.zoevita.net.br/?convite=CÓDIGO`, com o `SETUP_CODE` de produção (não fica no repositório). Depois que a conta existe, o servidor recusa outra.
