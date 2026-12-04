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

Cần env var `AHV_API_KEY` cho router `auto.ahvchat.com/v1`.

## Đè gì so với base

- **Model mặc định**: `AHV-Holding` (route `ahv-router`) thay vì
  `deepseek-v4-flash` của upstream. Combo router thấy models
  `AHV-Holding`, `AHV-Holding-TroLy`, `AHV-Holding-DEV`,
  `Grok-SuperHeavy`.
- **Web search**: tắt (DeepSeek search cần key riêng ta không có; sẽ
  mount Brave/Tavily/AHV-native trong bản sau).
- **System prompt**: persona tiếng Việt ngắn gọn, chỉ dùng biến `{{model}}`/`{{provider}}` (từ lõi 0.2.1 thư mục làm việc do dịch vụ working-directory gửi, không còn `{{cwd}}`). Với `ahv run --system-file F`, bot-runner thêm section `ahv:system-file` (chỗ persona suffix) chứa nguyên văn F, không nội suy `{{…}}`.
- **Lịch sử CLI, bot và Web** dùng chung kho Zstandard JSONL tại `$DSH_HOME/sessions`. Profile AHV thay cấu hình SQLite persistence cũ khi dựng cây plugin. Full-text search vẫn là chỉ mục riêng của Web, đọc lịch sử qua provider đang chạy. Nếu còn `.segments` trong kho, AHV dừng lúc khởi động để người vận hành đối sổ trước khi tiếp tục. [Diễn tập đối sổ và lùi](../../../scripts/prod/README.md#đối-sổ-lịch-sử-cli-và-web).

- Gọi lại cùng Session ID và `--request-id` để nhận kết quả của lượt đó, kể cả khi lượt khác dùng lại cùng phiên con. Khi kết quả của lượt giao việc chưa xác nhận được hoặc thao tác của con có kết quả chưa rõ, bot trả terminal `stopped` và thoát 1. Trường hợp thao tác chưa rõ có chẩn đoán `TOOL_OUTCOME_UNKNOWN`.
- Caller khôi phục gửi `--request-receipt-v2` cùng `--request-id` và kiểm `session_meta.request_receipt_version=2` trong JSONL. Với ID đã dành riêng khi bắt đầu phiên mới, dùng lại `--session-id` để mở phiên đó hoặc tạo nếu chưa có. Với phiên cũ dùng `--resume`.
- **`ahv run --resume`** dùng workspace chiếu từ `workspace-root/change` và thử lại thư mục gốc từ header nếu workspace đã mất. Phiên legacy thiếu cwd dùng đối số `--cwd` của lần chạy. `session_meta.cwd` và sandbox dùng cùng thư mục đã phân giải. Khi các thư mục đều mất, bot-runner giữ nguyên log, trả lỗi terminal `session_dir_missing` với thông báo `Session "…" not found at its project directory …` và thoát 1. Gói bot dùng mã lỗi và thông báo này để mở phiên mới ở thư mục dự án. Khi có nhiều thế hệ JSONL, mỗi lịch sử cũ phải khớp header, dấu mốc fork và chuỗi sự kiện đầu của thế hệ được mở ghi sau khi đọc theo định dạng hiện tại. Nếu không đối chiếu được, CLI giữ các log và yêu cầu người dùng sao lưu, đối chiếu lịch sử.
- Phiên Web có preset đang được giữ ghi trả lỗi terminal `internal_error`, mã thoát 1, với thông báo `Internal: session "…" is already owned by an active write handle`. Bot 0.0.507 dùng lỗi này để chuyển tin đến daemon Web đang giữ phiên. Khi phiên có preset mà không có writer, runner báo preset không được hỗ trợ.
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
