-- meta 表：运行时配置与认证秘密（会话签名密钥、管理员凭据）。
--
-- 只存"首次启动向导"与运行期需要持久化、但**不是账号 Token** 的那些值：
--   * 会话签名密钥（sessionSecret）
--   * Token 加密用的盐（encKeySalt）与口令校验值（encKeyCheck）
--   * 管理员用户名（adminUsername）与口令 hash（adminPasswordHash）
--
-- 账号 Token 的加密密钥**不在这里**——它由 TOKEN_PASSPHRASE + 本表的盐派生
-- （缺该 secret 即拒绝服务，fail-closed），密钥本身绝不落库、绝不默认放行。
--
-- 约定：key 为主键，value 一律 TEXT；时间/盐/hash 等编码后以字符串存。
-- 迁移文件只允许 DDL，不含任何密钥。

CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);