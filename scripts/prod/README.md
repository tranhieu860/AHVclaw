# AHV CLI production scripts

`release-cli.sh` prunes the download directory after a successful release. `mirror-prebuilt.sh` also prunes on every timer pass, including when it downloads nothing; `promote.sh` prunes after changing stable. This bounds old downloads left by earlier runs without changing the standalone prebuilt builder's staging directories.

Retention keeps the newest numeric `vN.N.N` version found in regular release files, every version named by `stable` and `canary` in `channels.json`, and one fallback: the highest version strictly below `stable` (compared as numbers) that is not below `store_floor` and whose `<tag>.json` and archives are all present as regular files. The CMS rolls `stable` back to the tag it pointed to just before, and needs that tag's files; an incomplete candidate is skipped in favour of the next lower one, and no candidate keeps nothing extra. Usually two versions remain; three while canary differs from stable. Optional `store_floor` is only a threshold the CMS writes: it must be a `vN.N.N` tag, but its files are neither kept nor required, so a floor version that is not newest, pointed to by a channel or the fallback is removed like any old release, and a floor without files is not an error. Cleanup refuses missing, malformed or invalid channel pointers (including a malformed `store_floor`) and stable or canary targets with missing files. Only complete `<tag>.json` and `ahv-cli-<tag>-linux-{x64,arm64}[-glibcN.N[.N]].tar.zst` names are eligible; all archive variants and orphan archives of an expired tag are removed individually, each tag's `<tag>.json` before the archives, so an interrupted cleanup never leaves a manifest naming deleted archives. Partial files, symlinks, directories, aliases such as `manifest.json`, and other files remain untouched.

The three channel writers and `prune-releases.py` take an exclusive `flock` on the channel directory inode before reading or writing channel state. Shell writers pass their locked descriptor in `AHV_CHANNEL_LOCK_FD`; cleanup verifies that it refers to the same directory. External channel writers must use the same directory lock. Cleanup also stops when it detects externally changed channel bytes or replaced artifacts. This protocol requires Linux `flock` and Python's `fcntl`; it creates no lock file and releases automatically when a process exits.

Run the temporary-directory checks with `python3 scripts/prod/tests/test-release-retention.py`. Run the selected behavioral mutants with `python3 scripts/prod/tests/test-release-retention-mutations.py`; they run copies of these scripts with fake build, git and curl commands and never publish. The test fixture redirects the release log into its temporary tree.

## Private Node

The wrapper uses the runnable, exact version pinned in `node-pin.json` from `$HOME/.ahv/node/v<version>/bin/node` and falls back silently to Node on `PATH`. Doctor reports whether the selected Node satisfies the installed engines. Before advancing a checkout with a target pin, `ahv update` requires either that private runtime or a PATH Node that satisfies the target engines.

The installer provisions private Node only when PATH Node fails the target engines check. Provisioning requires `flock` and takes the bot updater's exclusive `$HOME/.ahv/node/.lock` for staging, SHA-256 verification, extraction, publication and staging cleanup. It downloads the pinned archive from `https://nodejs.org/dist/` and releases the lock before running pnpm. The installer preserves existing `v*` directories, including an unusable directory at the target version.

## Standalone and package ownership

The standalone installer stages each build and checks the CLI and the bot runner resolved by the staged CLI before publication. The active standalone tree is `$AHV_HOME/.current/src` if the selector exists. The first install keeps a real checkout at `$AHV_HOME/src`. An existing `$AHV_HOME/.package-current` selects the package generation, even when the real checkout and standalone selector remain for earlier readers. A `src` symlink into `$AHV_HOME/versions/` or a wrapper that exports `AHV_CLI_TREE` identifies earlier package layouts. The adapter uses the named `AHV_CLI_TREE` during package staging and publication. The installer and package updater serialize publication through `$HOME/.ahv/.install.lock` when they share `$HOME/.local/bin/ahv`, including when the installer uses a custom `AHV_HOME`. A package selector or unfinished package publication blocks standalone publication there. Use a separate `AHV_BIN` for standalone installs alongside a package. Recovery of a custom install uses the launcher path recorded in its journal and preserves a launcher already taken over by the package updater.

The Node store is private to the user. Package cleanup takes the exclusive `$HOME/.ahv/node/.lock` and must resolve pin references from the active standalone tree and the retained standalone trees used for rollback under `$AHV_HOME/.releases/`, as well as package trees and pins in flight. Validate the selector and owned directory layout before following any standalone reference. Preserve runtimes when a reference cannot be determined safely, and preserve runtimes younger than 24 hours. Packages with a pin provision that runtime before activation. A pinless release uses Node on PATH.

## First standalone upgrade from v0.2.115

1. Stop admitting commands for the installation being upgraded. Pause bots, queues, scheduled jobs and manual invocations that use its public `ahv` entry point.
2. Wait for every `ahv` wrapper and its child processes to finish, including wrappers that have yet to dispatch to Node and readers that have already opened the adapter. Wait for session writers to finish before taking the backup. The v0.2.115 wrapper can resolve the public adapter path again after it has started in the old checkout.
3. Keep the current release and the verified rollback release available. Export the transactional installer from the reviewed destination commit and run it with `AHV_BRANCH="$ref" AHV_EXPECT_SHA="$sha" bash ./reviewed-install.sh`. Keep command admission paused during installation.
4. Verify the selected SHA, public `ahv --version` and `ahv doctor --json` before reopening command admission.

## Đối sổ lịch sử CLI và Web

Dừng mọi CLI, bot, Web và tác vụ bảo trì còn dùng kho. Giữ bản sao toàn bộ kho phiên kèm database, WAL, kho lạnh và đường dẫn đã ghi trong các route SQLite. Giữ cả kho attachment ứng với DSH home. Chạy từ cây lõi nguồn, khi thư mục đích chưa tồn tại:

```sh
pnpm exec tsx scripts/prod/reconcile-session-stores.ts "$DSH_HOME/sessions" "$STAGE"
```

Đầu ra `$STAGE/sessions` dùng Zstandard JSONL. `$STAGE/reconciliation.json` chỉ xuất hiện sau khi mở lại từng ID và kiểm tra header, cut, liên kết catalog, prefix fork SQLite và SHA-256 của chuỗi sự kiện. Công cụ chỉ ghép hai chuỗi cùng header và cut khi chuỗi này là prefix chính xác của chuỗi kia, và cả hai dùng chung các ID tham chiếu. Khi phân kỳ, ID gốc giữ nhánh JSONL. Nhánh SQLite có ID xác định trong manifest. ID trong header, catalog và thuộc tính nguồn tin của subagent được ánh xạ sang đúng nhánh SQLite. Nội dung người dùng, thứ tự và seq được giữ nguyên. `forkLineage` ghi parent và cut của segment SQLite khi xác định được chủ của segment.

`compatibility.candidate.status = "verified-store"` xác nhận kho stage đã mở lại bằng bộ đọc của cây chạy công cụ. `candidate.headless` liệt kê preset nguồn cần được runtime CLI/bot hỗ trợ. `compatibility.stable` ghi các trường hợp đã biết của v0.2.115, gồm side, preset khi tiếp tục qua headless và log nhiều frame trên Node 24. Trạng thái `unverified` vẫn cần chạy thử đúng runtime đích. Khi một đường cần dùng có trạng thái `blocked`, giữ runtime và kho đang dùng cho đến khi có phương án phục hồi cho đường đó.

Nếu kho gốc chứa plaintext, trộn encoding, có route SQLite đã dời hoặc có liên kết không biểu diễn được, công cụ trả mã 1 và ghi `$STAGE/reconciliation.status.json` khi đã tạo được stage. Giữ nguyên kho nguồn. Chạy lại sang đường dẫn stage mới sau lỗi hoặc ngắt tiến trình.

Trước đổi selector, mở bằng đúng SHA đích trên bản sao stage. Đối chiếu tất cả ID, cut, digest và từng ACK đã nhận với lịch sử đích; chạy tìm nội dung nếu Web dùng FTS. Đưa kho đã thử vào vị trí `$DSH_HOME/sessions` khi các tiến trình còn dừng, giữ kho cũ làm bản sao. Gỡ cấu hình thay JSONL bằng SQLite khỏi profile nếu runtime đích là bản cũ, và tạo lại chỉ mục FTS từ kho mới. Mọi lỗi đọc, dữ liệu mới mà SHA đích từ chối, hay thay đổi nguồn sau khi chụp phải chặn việc đổi selector. Chỉ thực hiện đổi selector bằng quy trình triển khai riêng sau khi xác minh đủ các điều kiện.
