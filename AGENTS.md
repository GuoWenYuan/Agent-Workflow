# Agent-Workflow development

Read `docs/Agent-Workflow产品方案-v1.0.md` and `docs/IMPLEMENTATION.md` before changing product behavior. Preserve the user's approved workflow: implementation direction visible, independent review, explicit approval of an exact artifact version before integration/commit, and final user acceptance.

Never commit credentials or `.workflow` runtime data. Keys stay in ignored local files and must not appear in logs, prompts, fixtures, screenshots, or exported packages. Before every repository submission inspect staged paths and run `node scripts/scan-secrets.js --staged`. The user directly authorizes repository commits in this session; application approval gates apply to application-run project work.

Runtime uses Node.js 22+ with no third-party application dependencies. Run syntax checks and tests appropriate to the change. The optional UI smoke test uses Playwright via a supplied development module path. Be candid about implemented capabilities; demo text must not masquerade as real execution or verified evidence.

Do not automatically erase user projects, workspaces, private knowledge, or Git history. Preserve existing edits. API tools, parallel scheduling, native desktop/tray and platform operations remain future scope until implemented and verified.
