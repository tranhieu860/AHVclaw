# Nâng lõi dsh (upstream → AHV CLI)

AHV CLI là fork mềm của [`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness).
Lõi được nâng **bằng tay, theo tag phát hành của upstream**, không tự động:
CMS `ahvclaw.com/admin` → *AHV CLI* chỉ báo "lõi dsh X — upstream mới nhất Y
(tụt N ngày)" và cảnh báo khi tụt quá 14 ngày; không có gì tự merge.

Lần gần nhất: `dsh-v0.2.1-rc.3` → `dsh-v0.2.3-alpha.3` (03/12/2026, Pha A việc
#1683 trên #48, 7.721 commit, 11 tệp xung đột). Lần trước: `dsh-v0.2.0-rc.2` →
`dsh-v0.2.1-rc.3` (26/10/2026, #937, 1.931 commit, 7 xung đột).

Upstream ghi mọi thay đổi cần sửa cấu hình/mã ở `docs/upgrade-guide/<bản>/*/guide.md`
— đọc hết các thư mục của những bản nằm giữa hai tag trước khi chạy thử.

### Ghi chú phát hành lõi 0.2.3-alpha.3

- Lõi lên dsh 0.2.3-alpha.3 và lớp gọi model `pi-ai` lên 1.3.0. Bot tiếp tục dùng
  `--session-id`, `--resume`, `--system-file`, `--model` và luồng JSONL. Lượt
  nối phiên chọn model theo lời gọi hiện tại và đợi cả cây subagent kết thúc.
  Router AHV giữ chỉ dẫn `--system-file` ở vai trò hệ thống khi nối phiên.
  Bốn model router AHV giữ cửa sổ 128.000 token, giới hạn đầu ra 64.000 và dùng
  16.384 token dư địa compaction. Khi đổi sang model không có cấu hình riêng,
  compaction lấy dư địa từ cửa sổ và giới hạn đầu ra của đích.
- Kho mặc định tiếp tục ghi JSONL `session.v4`. Bản lùi dùng bản cầu
  `bridge-023a3-events-fix2`, ghim commit
  `d272d56a08ab283621c638c270e865e93915927e` trên v0.2.115 làm mốc
  tương thích đọc/ghi. Nó nhận `workspace-root/change`, `team/mode`,
  `action-cards/decision`, `subagent/catalog` payload v3 có tên subagent,
  header `origin: "side"` và `team/task` v2 có `task.ownerName`.
  Nhánh `codex/cx-1683-fix5-t891-bridge` kế thừa mốc này và bổ sung cổng bot
  resume ở commit `321496842c41eb92d71c5c32d0fdf0592378d477`.
- Khi nối phiên trên lõi mới, ưu tiên workspace cuối còn dùng được và quay
  về thư mục gốc khi workspace đó đã mất. Schedule giữ lịch cũ khi đọc và
  ghi schema 2 kể từ lần thay đổi đầu tiên. Sao lưu kho Schedule trước khi thử.
- Node được hỗ trợ là `^24.22.3 || >=26.13.1`, pnpm 11.28.5. Wrapper ưu tiên
  Node riêng đúng pin rồi thử Node trên PATH. `ahv doctor` kiểm `engines.node`
  của lõi đang chạy. Bộ cài độc lập chỉ cấp Node riêng khi PATH không đạt.
  Bộ cập nhật gói bot cấp đúng pin trước kích hoạt ngay cả khi PATH đạt.
- Web giữ thương hiệu AHV, cổng đăng nhập ngoài trên loopback và kiểm tra
  Host/Origin. Auth/gửi log về DeepSeek và hai đường giọng nói cloud mới đều tắt
  trong profile AHV. Giữ kho subscriptions và các pin plugin của v0.2.115,
  riêng Skin Center lên 0.4.22 để dùng API settings hiện tại. Lệnh cài vẫn chọn
  skin AHV mặc định qua catalog và giữ lựa chọn đã lưu của người dùng.
- Profile `dsh --profile ahv-web` dùng cùng patch Web với wrapper `ahv web`. Khi
  gọi thẳng, Web dùng đăng nhập bằng token mặc định. Wrapper chọn chế độ đăng
  nhập ngoài khi bind loopback. Cả hai đường tắt heartbeat dshmarket.
- Trước khi phát hành, kiểm việc mở và nối phiên qua cả hai phiên bản, và
  xác nhận browser tool, skin, đăng nhập và gọi model trên đúng gói prebuilt.

### Ghi chú phát hành lõi 0.2.1-rc.3

- Lõi dsh lên 0.2.1-rc.3 (gồm 0.2.1-alpha.1…5, rc.1, rc.2). Lớp gọi model `pi-ai`
  lên 1.1.0. Định dạng phiên vẫn `session.v4`; phiên cũ của bot (cả phiên do lõi
  0.1.1-rc.1 ghi) mở tiếp được.
- `ahv run --model X` nay **thật sự** chạy model X. Từ lõi 0.2 (đã thử lại trên
  v0.2.78) cờ này bị bỏ qua: mọi lượt đi tới model mặc định của router dù
  `session_meta` báo X.
- Giao việc cho subagent: lõi mới trả lời của subagent về sau bằng một lượt nữa;
  `ahv run` chờ tới khi không còn subagent chạy rồi mới thoát.
- Phiên mà thư mục gốc (header `cwd`, vd `~/.ahv/versions/v0.2.60` đã dọn) bị
  xoá: lõi mới gắn sandbox và quyền ghi vào thư mục đó nên mọi lệnh hỏng;
  `ahv run --resume` không chạy lượt mà báo lỗi `internal_error` "Session … not
  found" (`reason: session_dir_missing`), gói bot hiện tại mở phiên mới ở thư
  mục dự án (mất ngữ cảnh phiên cũ, lệnh chạy được). v0.2.79 cũng hỏng lệnh
  trong phiên như vậy (`spawn bwrap ENOENT`).
- Giữ nguyên: tắt gửi dữ liệu về DeepSeek (thêm tắt tìm kiếm/fetch qua
  api.deepseek.com mới của lõi), kho tài khoản không bị xoá khi làm mới lỗi,
  thương hiệu AHV trên web, hợp đồng `ahv run` của bot.
- **Lùi bản**: phiên đã có một lượt dùng công cụ trên lõi 0.2.1 ghi sự kiện
  `job/registered`/`job/settled` (và `working-directory/change` khi model đổi
  thư mục) mà lõi rc.2 không biết → v0.2.78 trở xuống từ chối mở phiên đó. Xem
  mục "Phát hành + lùi".
- `ahv web --host 0.0.0.0` (hay `::`) bị lõi mới từ chối; ahv-web phải bind một
  địa chỉ cụ thể (máy AHV dùng 127.0.0.1 sau cổng đăng nhập).

### Ghi chú phát hành lõi 0.2.0-rc.2 (AHV CLI v0.2.59)

- Lõi dsh lên 0.2.0-rc.2. Phần lớn thay đổi của upstream là ứng dụng Desktop/Windows
  và giao diện web (ô tìm model, câu hỏi có hẹn giờ, mở thư mục từ cây tệp).
- Lớp gọi model `pi-ai` lên 0.87.1 (đường router AHV đi qua lớp này).
- Định dạng phiên không đổi (vẫn `session.v4`): phiên cũ của bot mở tiếp được,
  lùi về v0.2.58 vẫn đọc được phiên.
- Giữ nguyên: tắt gửi dữ liệu về DeepSeek, kho tài khoản không bị xoá khi làm mới
  lỗi, thương hiệu AHV, hợp đồng `ahv run` của bot.
- Plugin có `peerDependencies` đòi lõi ≥ 0.2.0-rc.2 (vd `@anweat/dsh-browser` 0.2.0)
  từ bản này mới nâng được — registry đang giữ dsh-browser < 0.2.0, gỡ giữ là việc riêng.

## Vì sao phải nâng lõi đúng hạn

Plugin trong bundle AHV (`packages/bundle/ahv/package.json`) được ahv-admin tự
nâng pin mỗi ngày. Tác giả plugin viết cho lõi dsh mới; lõi cũ thiếu API là
`ahv run` sập. Sự cố thật: v0.2.50 (28/09) — `@anweat/dsh-browser` 0.1.15 gọi
`z.boolean().default().volatile()` của schemastery, có từ upstream #4579
(21/09, dsh 0.1.7-rc.2); lõi 0.1.1-rc.1 không có → mọi `ahv run` lỗi
`...volatile is not a function`.

## Quy trình

```bash
git fetch upstream --tags
git tag -l 'dsh-v*' --sort=-creatordate | head      # chọn tag đích (rc/phát hành, không lấy master)
git worktree add -b upgrade-dsh-<x.y> ../AHVclaw-upg master
cd ../AHVclaw-upg
git -c merge.renameLimit=20000 merge --no-ff --no-commit dsh-v<x.y.z>   # KHÔNG rebase lịch sử
```

Giải xung đột theo bảng dưới, rồi `pnpm install --no-frozen-lockfile`
(`PNPM_CONFIG_MINIMUM_RELEASE_AGE=0`) để dựng lại `pnpm-lock.yaml`.
Commit gộp chạy lefthook (lint, third-party notices, ghép bản dịch) — đừng
`--no-verify`.

### Các điểm vá AHV phải còn sau mỗi lần gộp

| Tệp | Bản vá AHV | Khi xung đột |
|---|---|---|
| `apps/cli/package.json` | bin `ahv`; phụ thuộc `@ahvclaw/dsh-bundle-ahv` | giữ cả hai (0.2 chỉ phân giải plugin trong bao đóng phụ thuộc của bản cài — thiếu dòng này là bot-runner không nạp, `ahv run` treo) |
| `apps/cli/src/bin.ts` | `withAhvDefaultProfile()` | lấy bản upstream, cấy lại hàm quanh `process.argv.slice(2)` trong `parseDshArgs(...)` (rc.2: thêm tham số thứ 3 `manageDesktopProfile`; 0.2.1 không đổi) |
| `apps/cli/src/profile-boot.ts`, `packages/boot/app-boot/src/profile.ts`, `apps/cli/tests/profile-mcp.spec.ts` | Profile dùng cả AHV và Web App lấy patch Web, gồm các profile đã lưu. Boot trực tiếp đặt opt-out của AHV trước khi mount plugin. | So ca trực tiếp `--profile ahv-web` với wrapper và kiểm profile headless vẫn chọn patch headless. |
| `packages/util/official-bundles/src/bundles.ts` | profile `ahv`, `ahv-web` | thêm vào `PROFILE_TEMPLATES`. Lõi 0.2.3 chuyển danh sách từ app-boot sang gói official-bundles. |
| `packages/bundle/ahv/**` | bundle AHV (router, persona, plugin, bot-runner) | của AHV; soát id dòng base/headless còn tồn tại, khoá cấu hình đổi tên (0.2: `persona` → `personaPrefix`), dòng upstream đã đưa vào base (0.2: storage, projection-cache) |
| `packages/bundle/ahv/src/bot-runner.ts`, `cordis.patch.bot.yml`, `cordis.patch.list-models.yml` | `ahv run`: JSONL, ghim model cho Agent, `--system-file` nguyên văn, đợi cây subagent và theo dõi `agent/error`. `--resume` phiên mất thư mục gốc trả `session_dir_missing`. | đối chiếu runner headless upstream. Từ 0.2.3, đặt route qua `agentOptions` lúc tạo và `agent.model.select()` lúc nối, đợi `waitForTreeWork`. Sandbox của bot lấy cwd từ `botStartup`; đường catalog dùng cwd của tiến trình. |
| `packages/bundle/ahv/package.json` | ngoài plugin, khai các gói lõi mà plugin AHV đòi làm peer (`workspace:^`: client-*, settings, tools, commands, attachment, home-paths, host-webserver, web) | thiếu thì lõi mới không thoả khoảng peer cũ của plugin, `pnpm install` đi tìm bản 0.1/0.2.0 trên npm và hỏng (`ERR_PNPM_NO_MATCHING_VERSION`); peer mới của plugin thì thêm vào đây |
| `packages/session/session-list-metadata` | projection cho `ahv run` | đồng bộ với `sessionListMetadata` của session-controller |
| `packages/session/session-format-v0-to-v1/src/ahv-fork-legacy.ts` | chuẩn hoá phiên do lõi 0.1.1-rc.1 ghi | giữ; thiếu là mọi hội thoại bot cũ bị từ chối |
| `packages/client/connection/src/index.ts`, `packages/client/connection/src/types.ts` (`browserAuth: external`) | ahv-web bind loopback sau cổng ahv-web-ui-auth | 0.2.3 đăng ký Peer chủ qua `connection.authentication` sau rào Host/Origin. Tắt `authentication-token` khi external, trả 401 tại `/connect`, kiểm listener loopback. Giữ biểu thức `ctx.webStartup.trustedHosts` theo hàng connection web-app. |
| `packages/bundle/ahv/cordis.patch*.yml` và `ahv-wrapper.sh` | Tắt telemetry, log phiên, đăng nhập, API chính thức và inventory DeepSeek. Tắt thêm cloud ASR/TTS, product analytics và heartbeat dshmarket. | Giữ `DSH_TELEMETRY_DISABLED=1`, `DO_NOT_TRACK=1` và `DSH_MARKET_TELEMETRY=0`. Soát các đường gửi dữ liệu mới, chạy `scripts/prod/tests/test-no-telemetry.sh --strict`. |
| `packages/bundle/web-app/presets/*.patch.yml` | Bốn preset Web có `modelPolicies` cho router AHV với 16.384 token dư địa. | Giữ mức này khi dựng lại preset vì Web gắn compaction theo preset. |
| `packages/compaction/compaction-basic/src/{config,summarizer,types}.ts`, `packages/compaction/compaction-basic/tests/compaction-basic.spec.ts` | Tính dư địa và giới hạn tóm tắt mặc định từ ngân sách model đích nếu thiếu cấu hình riêng. | Giữ kiểm tra với cấu hình tường minh và thử đổi sang model 128k của nhà cung cấp khác. |
| `packages/llm/llm-pi-ai/src/catalog.ts`, `packages/llm/llm-pi-ai/src/config.ts`, `packages/llm/llm-pi-ai/tests/compat-upgrade.spec.ts` | Cho phép bật role `system` giữa hội thoại trên OpenAI Completions. AHV bật opt-in cho router của mình. | Chạy hai lượt `--resume --system-file` và kiểm role hệ thống trong request provider. |
| `docs/config-catalog.md`, `docs/config-catalog.zh.md` | Danh mục cấu hình sinh từ các kiểu mà AHV thay đổi. | Chạy `pnpm run gen-config-catalog` rồi kiểm bằng `pnpm run verify-config-catalog`. |
| `packages/client/**/locales.ts`, `apps/web/index.html`, `vite.config.ts`, `Rows.module.css` | thương hiệu AHV, tiêu đề, lời chào, thao tác hàng trên màn cảm ứng | lấy upstream, thay chữ |
| `pnpm-workspace.yaml` | allowBuilds + miễn tuổi phát hành cho plugin AHV; override `playwright: 1.62.1` (dsh-browser dùng bản hoist, máy AHV có Chromium 1234) | upstream + khối AHV; `scripts/prod/tests/test-browser-playwright.sh` phải xanh |
| `patches/dsh-plugin-subscriptions.patch` (+ khoá theo tên trong `patchedDependencies`) | kho `~/.dsh/plugins/subscriptions/auth.json` là kho gốc của máy: làm mới lỗi (kể cả lỗi vĩnh viễn: Codex `refresh_token_reused/expired/invalidated`, `invalid_refresh_token`, `invalid_grant`; Claude/Grok/Antigravity `invalid_grant`; Copilot 401/403) KHÔNG xoá phiên của bất kỳ nhà cung cấp nào, vẫn báo `INVALID_CREDENTIAL`; token chết không gửi lại trong tiến trình; kho có phiên khác (login-sync) thì chạy hook auth-changed để pool bỏ án nghỉ; mọi lần ghi kho giữ lại mục plugin bỏ qua khi đọc (tài khoản thiếu token, nhà cung cấp lạ, mục không đọc được; đăng nhập mới bên cạnh mục không đọc được thì gộp tài khoản của mục đó — những mục này không hiện ở giao diện, bỏ bằng `ahv login forget <provider> <khoá>`; ghi kho không có khoá giữa các tiến trình, như trước); chỉ đăng xuất do người dùng mới xoá | nâng pin plugin: vá không áp được thì `pnpm install` đỏ (`ERR_PNPM_PATCH_FAILED`; admin hoàn tác pin, `install.sh` dừng) → chuyển vá sang bản mới; `scripts/prod/tests/test-subscriptions-keep-session.mjs` phải xanh (release-cli + CI prebuilt chạy trên cây dựng) |
| `scripts/install-ahv-skin.sh` | skin-center của profile Web đúng bản trong cây cài từ `@linxin666/dsh-web-ui-all`. Ghi `skins/ahv` vào manifest cục bộ để skin có trong catalog. | Giữ web-ui-all 0.2.9 và dùng override skin-center 0.4.22. Bản 0.2.9 gọi `installSettingsSection` đã bỏ. Chọn mặc định trước khi gắn hàng plugin và kiểm bằng `scripts/prod/tests/test-ahv-skin-version.sh` cùng Chromium. |
| `README.md`, `README.i18n.yaml`, `.gitlab-ci.yml` (xoá) | trang AHV | giữ phía fork |
| `scripts/prod/**`, `scripts/install-ahv-skin.sh`, `.github/workflows/prebuilt.yml` | công cụ phát hành AHV | của AHV |
| `packages/bundle/ahv/cordis.patch*.yml`, `retired-models.ts`, `scripts/prod/ahv-bot.mjs` | Gọi thẳng AHV AI với khoá của máy (#976), giữ route `ahv-router` và chuyển `ahv-qwen38` sang `AHV-Holding`. | kiểm cả model chọn mặc định, model chỉ rõ trên CLI và model phục hồi từ phiên Web. |
| `scripts/prod/ahv-bot.mjs`, `bot-list-models.ts` | Catalog làm mới theo tuổi và hạn 8 s (#1280, #1477), fallback khi spawn lỗi và warnings đã lọc (#1209). | soát cấu trúc catalog từ `ctx.llm` và chạy các bài models-refresh/child-warnings trong HOME tạm. |
| `patches/dsh-plugin-subscriptions.patch`, `scripts/prod/ahv-bot.mjs` | Giữ TTL refresh, khoá auth tự phục hồi (#1083), san phẳng kho nhiều tài khoản và giữ mục lạ (#1430, #1435). | kiểm lock recovery, interop và import với kho giả. Bài import phải cô lập HOME, CLAUDE_CONFIG_DIR và mạng (#1478). |
| `scripts/prod/ahv-plugin-grants.mjs`, `ahv-wrapper.sh` | Grant peer theo `package@phiên bản` và đúng phiên bản dsh trong `compatibility.json`; giữ grant người dùng. | dùng trình kiểm peer của core, sau đó chạy plugin thật. Browser 0.2.3 cần grant với 0.2.3-alpha.3. |
| `scripts/prod/prune-releases.py`, `release-cli.sh`, `promote.sh`, `mirror-prebuilt.sh` | Giữ bản tải mới, các con trỏ và bản ngay trước stable (#1053, #1331). Sàn kho là ngưỡng cho phép lùi. | giữ cách kiểm sàn và chạy các bài retention, mirror, promote với thư mục giả. |
| `.gitattributes`, `.gitignore` | Giữ thống kê repo fork, whitespace bản vá và bỏ qua `AHV_VERSION` sinh lúc cài. | lấy thêm quy tắc upstream và giữ các dòng AHV. |

## Kiểm bắt buộc trước khi phát hành

1. `pnpm run build` xanh.
2. Test liên quan: `npx vitest run packages/client/connection/tests packages/session/session-format-v0-to-v1/tests packages/bundle packages/boot/app-boot/tests apps/cli/tests packages/client/ui-sidebar/tests packages/llm/llm-pi-ai/tests packages/session/working-directory packages/subagent/subagent packages/jobs`
   và `for t in scripts/prod/tests/*.mjs; do node $t; done` (+ `bash scripts/prod/tests/test-*.sh`).
   `release-cli.sh` tự chạy `smoke-run.sh` (một `ahv run` thật), `test-browser-playwright.sh` và `test-subscriptions-keep-session.mjs` trên bản dựng.
   Trên #48, `packages/client/connection/tests/binary-rpc.host.spec.ts` (gzip/none qua HTTP bridge)
   hết giờ 5 s do môi trường máy đó; cùng tệp chạy xanh trên #20 (04/10); chạy với
   `--testTimeout=60000` thì xanh ở #48 (26/10).
3. Chạy thật từ cây vừa dựng trong một HOME tạm (không đụng `~/.ahv` thật):
   `ahv --version`, `ahv doctor`, `ahv run --prompt-file … --output jsonl`
   (ra `assistant_final` + `turn_end completed`), `ahv models list --json`,
   `ahv login usage --json`, `ahv sessions list --json`, `ahv web` (Playwright).
   Lượt có gọi công cụ kiểm bằng tài khoản thật qua `--model` (cổng kênh thử #20: mỗi
   nhà một câu + một lượt công cụ) và soi `request/header` trong log phiên: provider/model
   phải đúng cái đã chọn (trước 0.2.1 `--model` bị bỏ qua, mọi lượt đi tới router).
   HOME tạm cần `~/.cache/ms-playwright` trỏ tới Chromium 1234 thì công cụ trình duyệt mới chạy.
   Chạy `--resume` phiên thật bằng đúng user bot (`sudo -u ahvproxy`, HOME tạm) — dưới
   user khác lượt chạy sẽ lỗi `EACCES … AHV-ahvclaw/.git` dù phiên đã khôi phục được.
4. **Phiên cũ phải tiếp tục được**. Trên bản sao kho phiên, kiểm catalog và
   resume qua lõi mới. Kiểm cả vị trí và nội dung của tệp thế hệ gốc sau nâng.
5. **Lùi bản và tiến lại**. Trên bản sao, tạo fork thường/lồng từ alpha.3, nối
   vào JSONL thường/nén qua cầu đã ghim, rồi đọc lại trên alpha.3. Kiểm riêng
   `ahv run --resume` và một tool trong sandbox của bản cầu. Cổng đọc/ghi
   persistence và cổng bot resume có điều kiện khác nhau.
6. `/etc/default/ahv-web` mọi máy: `AHV_WEB_BIND_HOST` là địa chỉ cụ thể (lõi 0.2.1
   từ chối `0.0.0.0`/`::`).
7. Plugin bị lõi mới tắt vì `peerDependencies`: wrapper gọi
   `scripts/prod/ahv-plugin-grants.mjs` cấp miễn trừ đúng `tên@bản` mà bản
   phát hành đóng gói, cho đúng phiên bản dsh — nên chỉ phát hành sau khi
   bước 3 chạy thật các plugin đó.

## Lần nâng đầu của CLI cài độc lập từ v0.2.115

Chạy installer của commit đích từ một checkout kiểm định riêng **trước lần
pull đầu tiên**. Wrapper đã phát hành ở v0.2.115 gọi `git pull --ff-only` trên
cây đang chạy trước bước dựng. Nếu dựng lỗi, Git và manifest có thể đi trước
wrapper, bản dựng và `AHV_VERSION`. Dùng quy trình dưới đây cho cả cài theo
nhánh và cài detached từ tag cũ. Dừng thao tác update song song của wrapper cũ.

```bash
# Điền SHA đầy đủ đã soát, ref đích đã duyệt và checkout nguồn riêng.
installer=$(mktemp)
git -C "$approved_checkout" show "$approved_sha:scripts/prod/install.sh" > "$installer" &&
  AHV_BRANCH="$approved_ref" AHV_EXPECT_SHA="$approved_sha" bash "$installer"
```

Giữ `AHV_HOME` và `AHV_BIN` của lần cài ban đầu nếu chúng dùng đường dẫn tùy
chỉnh. Installer dùng origin của checkout đang cài, kiểm đích trước khi dựng
và yêu cầu fast-forward khi đích là nhánh. Dùng nhánh đã duyệt để các lần
`ahv update` tiếp theo có upstream. Cài từ một tag đích sẽ ở detached HEAD.
Nếu wrapper cũ đã pull, đối chiếu Git, `AHV_VERSION` và bản dựng, rồi phục hồi
bản sao cùng revision trước khi chạy quy trình. Với CLI do gói bot quản lý,
dùng đường cập nhật gói đã được soát ở #1689.

Bộ cài giữ `$AHV_HOME/src` của checkout ban đầu. Sau lần nâng, cây đang chạy
ở `$AHV_HOME/.current/src`. Adapter đã chạy giữ cây của release nó đã mở.
Trong lúc nâng từ v0.2.115, tránh khởi chạy wrapper cũ vì nó tra đường adapter
khi đến bước dispatch. Wrapper mới đã ghim cây và adapter vật lý. Tệp cục bộ chưa track và chưa ignore được mang sang nếu
đích còn chỗ cho nó. Bộ cài mang sang `.env` ở gốc để giữ cấu hình CLI, và
giữ các tệp ignore khác trong checkout cũ. Gói prebuilt bỏ qua `.env`. Cất riêng bản sao
cấu hình và dữ liệu trước khi nâng. Nếu phiên cài bị ngắt, chạy lại cùng
installer. Nó lấy khóa và dùng `.install-pending` cùng đích thực trên đĩa để
phục hồi. Giữ các cây đã kích hoạt đến khi reader dùng chúng thoát.

## Phát hành + lùi

- Gộp nhánh vào `master` (merge, không squash), rồi `scripts/prod/release-cli.sh`
  (tag `v0.2.N`, dựng, **smoke có `ahv run` thật**, prebuilt, kênh canary, push).
- Câu «v0.2.115 chứa `0ca14f1a03`» là sai. `origin/master` lúc gộp Lô 6 là
  `0ca14f1a03` (v0.2.104 cộng #1477/#1478). Các tag v0.2.105–v0.2.115 chưa
  từng gộp vào master, và `0ca14f1a03` không phải tổ tiên của tag v0.2.115.
  `release-cli.sh` phải ra tag từ nhánh rel đã soát, không từ master.
- CMS chỉ đưa canary → stable khi máy canary báo `ahv run` thật đạt trên đúng
  tag đó (cổng `run_ok`), sau thời gian ngấm.
- **Sàn an toàn kho** (30/09): v0.2.49 và v0.2.53–v0.2.55 xoá tài khoản khỏi kho
  khi làm mới token lỗi, nên không đường lùi nào xuống dưới sàn (mặc định
  v0.2.56; CMS ghi `store_floor` vào `channels.json`, chỉ hạ được ở CMS → Cài
  đặt với câu gõ xác nhận). `promote.sh` và bước kênh của `release-cli.sh` từ
  chối tag dưới sàn (`scripts/prod/tests/test-promote-floor.sh`); updater gói
  bot ≥ 0.0.412 cũng vậy. Bản sau này mà lại mất tài khoản kho thì đừng phát
  hành; sửa xong mới nâng sàn lên bản đó (sàn không cao hơn `stable`).
- **Lùi từ lõi 0.2.1 về lõi rc.2 (≤ v0.2.79)**: phiên đã có lượt dùng công cụ trên
  0.2.1 không mở được ở bản cũ (bot nhận `internal_error terminal`). Trước khi đưa
  0.2.1 ra cả đội, phát hành một bản cầu trên lõi rc.2 biết ba loại sự kiện
  `job/registered`, `job/settled`, `working-directory/change` (không ảnh hưởng lịch
  sử model), đưa bản cầu lên stable và coi nó là đích lùi thấp nhất của 0.2.1.
  Đã thử nguyên mẫu (thêm ba tên vào `KNOWN_SESSION_EVENT_TYPES` của rc.2): v0.2.78 +
  cầu mở và nối tiếp được phiên 0.2.1, rồi 0.2.1 mở lại phiên đó được (26/10, #48).
  Bản thật phải khai báo ba sự kiện trong `SessionEventMap` và sinh lại catalog
  (`pnpm run gen-persistence-catalog`), không sửa tay tệp sinh.
- **Lùi từ 0.2.3-alpha.3**. Ghim tag lùi vào SHA cầu đã duyệt. Mốc fix2
  `d272d56a08ab283621c638c270e865e93915927e` nhận các fork V4 thông thường
  và lồng có sự kiện kế thừa. Với cổng bot resume vòng 5, đối chiếu
  `321496842c41eb92d71c5c32d0fdf0592378d477` trong hồ sơ #20. Sandbox của cầu vẫn cần thư mục gốc trong header.
  Khi thư mục đó mất và workspace mới còn, runner vòng 5 báo
  `bridge_workspace_unavailable` và giữ khả năng nối lại cùng ID trên lõi
  hoặc sau khi khôi phục thư mục gốc.
- Diễn tập trên bản sao đã dừng ghi. Updater gói chọn tag lùi đã ghim và giữ
  sàn kênh. Bộ cài độc lập có thể trỏ lại `.current` về release vật lý đã
  kiểm, dưới khóa `.install.lock`. Kiểm SHA, `AHV_VERSION`, wrapper, adapter,
  doctor và tệp do người dùng tạo trước khi mở ghi. Sao lưu Session SQLite
  bằng snapshot nhất quán trước nâng schema 1 → 3. Lùi SQLite dùng bộ DB
  schema cũ đã sao lưu, gồm sidecar nếu có, hoặc bản sao JSONL đã kiểm qua cầu.
- Tiến lại sau khi lùi. Với kho JSONL, giữ tất cả các thế hệ và mtime
  (`cp -a`, `rsync -a`). Khi mở ghi, bot, headless và Web tiếp tục trên
  thế hệ cao nhất nếu các thế hệ giữ lại khớp tiền tố sau khi di trú.
  Mtime mới hơn ở tệp cũ không ngăn nối khi lịch sử vẫn khớp.
  Catalog của con sinh sau khi nâng vẫn ở đúng vị trí trong log hiện hành.
  Nếu lịch sử rẽ nhánh, bot báo soát lịch sử ở cả text và JSONL, kể cả khi
  thư mục dự án đã mất. Giữ nguyên tên, byte và mtime, rồi đối chiếu các lượt
  riêng của mỗi thế hệ trên bản sao trước khi mở ghi.
- `ahv sessions show/list` chỉ đọc tệp tên chuẩn có mtime mới nhất
  theo độ chính xác của hệ tệp. Khi mtime bằng nhau, ưu tiên thế hệ cao hơn,
  rồi bản nén. `show` trả lỗi đọc khi log hỏng và báo thiếu phiên khi
  không tìm thấy ID. `list` ghi lỗi kèm đường dẫn trong mục tương ứng.
- Máy chỉ từng chạy lõi 0.2 (không có farm `~/.dsh/profiles/node_modules`) lùi
  về tag 0.1: updater gói bot (từ bản có `warm_ahv_cli_profile_for_user`) chạy
  `ahv models list` + `ahv version` bằng user bot để lõi 0.1 dựng farm trước khi
  ahv-web khởi động lại.

## Hotfix

Chỉ cần một sửa lẻ của upstream: `git cherry-pick <sha>` lên `master` thay vì
gộp cả tag, ghi rõ sha upstream trong commit.
