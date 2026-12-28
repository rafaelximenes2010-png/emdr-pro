-- ZOEVITA · servidor seguro (Cloudflare D1)
-- O servidor nunca recebe dados clínicos em claro: o cofre (vault) é cifrado no aparelho
-- com uma chave que só a senha da profissional (ou o código de recuperação) abre.

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL DEFAULT '',
  role          TEXT NOT NULL DEFAULT 'psicologa', -- psicologa: única que abre prontuários e cópias; equipe (futuro): sem acesso a eles
  crp           TEXT NOT NULL DEFAULT '',
  vault_id      TEXT NOT NULL,
  kdf_salt      TEXT NOT NULL,          -- sal público do PBKDF2 feito no aparelho
  kdf_iter      INTEGER NOT NULL,
  auth_hash     TEXT NOT NULL,          -- SHA-256(pimenta + chave de login derivada no aparelho)
  wrapped_pw    TEXT NOT NULL,          -- chave do cofre embrulhada pela senha (só o aparelho abre)
  rec_salt      TEXT NOT NULL,
  rec_hash      TEXT NOT NULL,          -- SHA-256(pimenta + chave de login do código de recuperação)
  wrapped_rec   TEXT NOT NULL,          -- chave do cofre embrulhada pelo código de recuperação
  totp_enc      TEXT,                   -- segredo do 2º fator, cifrado com a chave do servidor
  totp_on       INTEGER NOT NULL DEFAULT 0,
  totp_last     INTEGER NOT NULL DEFAULT 0, -- último passo usado (impede reaproveitar o código)
  fails         INTEGER NOT NULL DEFAULT 0,
  locked_until  INTEGER NOT NULL DEFAULT 0,
  created       INTEGER NOT NULL,
  updated       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  created     INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  expires     INTEGER NOT NULL,
  device      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS vaults (
  id        TEXT PRIMARY KEY,
  version   INTEGER NOT NULL DEFAULT 0,
  updated   INTEGER NOT NULL DEFAULT 0,
  size      INTEGER NOT NULL DEFAULT 0,
  chunks    INTEGER NOT NULL DEFAULT 0,
  sha       TEXT NOT NULL DEFAULT '',
  device    TEXT NOT NULL DEFAULT ''
);

-- Conteúdo cifrado, em pedaços de até 1 MB (limite de 2 MB por linha no D1)
CREATE TABLE IF NOT EXISTS blobs (
  vault_id  TEXT NOT NULL,
  version   INTEGER NOT NULL,
  idx       INTEGER NOT NULL,
  data      BLOB NOT NULL,
  PRIMARY KEY (vault_id, version, idx)
);

-- Versões guardadas como cópia: diária (30 dias), mensal (12 meses) e antes de restaurar
CREATE TABLE IF NOT EXISTS versions (
  vault_id  TEXT NOT NULL,
  version   INTEGER NOT NULL,
  created   INTEGER NOT NULL,
  size      INTEGER NOT NULL,
  chunks    INTEGER NOT NULL,
  sha       TEXT NOT NULL,
  device    TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (vault_id, version)
);
CREATE TABLE IF NOT EXISTS snapshots (
  vault_id  TEXT NOT NULL,
  kind      TEXT NOT NULL,              -- diaria | mensal | antes-restaurar
  day       TEXT NOT NULL,              -- AAAA-MM-DD (horário de Recife)
  version   INTEGER NOT NULL,
  created   INTEGER NOT NULL,
  PRIMARY KEY (vault_id, kind, day)
);

-- Registro de acessos (sem conteúdo clínico)
CREATE TABLE IF NOT EXISTS audit (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts       INTEGER NOT NULL,
  user_id  TEXT,
  event    TEXT NOT NULL,
  ip       TEXT NOT NULL DEFAULT '',     -- impressão do IP (HMAC), não o IP
  device   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS audit_user ON audit(user_id, ts);

-- Limite de tentativas por IP
CREATE TABLE IF NOT EXISTS throttle (
  k       TEXT PRIMARY KEY,
  n       INTEGER NOT NULL,
  until   INTEGER NOT NULL
);
