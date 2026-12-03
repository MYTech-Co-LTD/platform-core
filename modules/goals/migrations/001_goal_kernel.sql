-- 001_goal_kernel.sql — goals 模块内核（F0.0，计划 2026-12-03-goal-zero-code-scheme-period）
--
-- 只建 schema；方案/期表在 002（F0.1）。
-- 幂等：部署脚本每次全量重跑全部迁移（团队规则 db-migration §1）。
create schema if not exists goals;
