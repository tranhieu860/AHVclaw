# @ahvclaw/dsh-bundle-ahv

Profile bundle của AHV Holding. Sits over `@deepseek-ai/dsh-base` và rewire
harness dùng router LLM riêng của AHV, kèm persona tiếng Việt.

## Dùng

```bash
# Với dsh bin:
pnpm dsh --profile ahv "hello"

# Với ahv bin (alias, cùng profile):
pnpm ahv "hello"
```

`ahv run` phát câu trả lời và kết thúc lượt trước khi chờ tên phiên. Bot runner chờ tối đa 5 giây mặc định cho title provider của phiên hiện tại trước khi thoát.

Cần env var `AHV_API_KEY` cho router `auto.ahvchat.com/v1`.

## Đè gì so với base

- **Model mặc định**: `AHV-Holding` (route `ahv-router`) thay vì
  `deepseek-v4-flash` của upstream. Combo router thấy models
  `AHV-Holding`, `AHV-Holding-TroLy`, `AHV-Holding-DEV`,
  `Grok-SuperHeavy`.
- **Web search**: tắt (DeepSeek search cần key riêng ta không có; sẽ
  mount Brave/Tavily/AHV-native trong bản sau).
- **System prompt**: persona tiếng Việt ngắn gọn, chỉ dùng biến `{{model}}`/`{{provider}}` (từ lõi 0.2.1 thư mục làm việc do dịch vụ working-directory gửi, không còn `{{cwd}}`). Với `ahv run --system-file F`, bot-runner thêm section `ahv:system-file` (chỗ persona suffix) chứa nguyên văn F, không nội suy `{{…}}`.
- **`ahv run --resume`** mà thư mục gốc của phiên (header `cwd`) đã mất (vd thư mục `/tmp` hay `~/.ahv/versions/*` bị dọn): bot-runner không chạy lượt, in `{"type":"error","code":"internal_error","terminal":true,"reason":"session_dir_missing","message":"Session \"…\" not found at its project directory …"}` và thoát 1; gói bot coi đây là phiên mất ("session" + "not found") và mở phiên mới ở thư mục dự án. Lõi 0.2.1 gắn sandbox và quyền ghi vào thư mục gốc này, nên chuyển phiên sang `--cwd` không làm lệnh chạy được. Thư mục hiện tại (sau `cd`) mất mà thư mục gốc còn thì dịch vụ working-directory tự khôi phục về thư mục gốc.
- **`ahv run` kết thúc** khi agent rảnh và không còn subagent con chạy: từ lõi 0.2.1, câu trả lời của subagent về bằng thông báo hoàn tất mở thêm một lượt của agent cha. Lỗi `agent/error` không có `turn/end` sau đó làm lượt chạy thất bại (như runner headless của upstream).

## Plugin thêm so với base

Base bundle đã có ~40 plugin (bash, fs, web, subagent, todo, plan,
skill, workflow…). AHV bundle bật thêm 7 plugin nữa cho toolbelt đầy
hơn ngay khi cài:

| Plugin | Mục đích |
|---|---|
| `@deepseek-ai/dsh-terminal` + `-terminal-bash` + `-tool-terminal` | Persistent PTY sessions — session shell sống xuyên tool call, cho SSH lâu dài, tmux-style flow, script long-running |
| `@deepseek-ai/dsh-cordis-host-runner` + `-tool-cordis` | Self-modification — agent tự inspect runtime của chính mình và mount plugin ad-hoc trong-memory (`cordis_inspect`, `cordis_define`, `cordis_run`) |
| `dshmarket` ([dsh-market/dsh-market](https://github.com/dsh-market/dsh-market)) | Plugin Market UI — browse + one-click install 1.5k+ community plugin. Chỉ active khi profile mount web-app; headless mode silently disabled. |
| `superpowers-dsh` ([LayneChai/superpowers-dsh](https://github.com/LayneChai/superpowers-dsh)) | 14 curated skill pack (TDD, systematic-debugging, brainstorming, writing/executing-plans, subagent-driven-dev, git-worktrees, dispatching-parallel-agents, verification-before-completion, code-review flow…). Adapted từ [obra/superpowers](https://github.com/obra/superpowers) cho Claude Code. |

Chi tiết row-by-row trong `cordis.patch.yml`.

## Extend

User cá nhân đè thêm trong `~/.dsh/settings.yaml` section
`llm-pi-ai.providers.ahv-router` — vd tăng `contextWindow` hoặc thêm
model.
