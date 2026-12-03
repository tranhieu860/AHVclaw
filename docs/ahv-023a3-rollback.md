# Lùi AHV CLI từ dsh 0.2.3-alpha.3 về bản cầu rc.3

- **Thư mục làm việc.** Bản cầu áp cả `working-directory/change` (công cụ đổi thư mục của rc.3) và `workspace-root/change` (đổi gốc dự án từ Host). Alpha.3 chỉ áp `workspace-root/change`. Sau khi lùi hoặc tiến lại, một phiên có sự kiện đổi thư mục cũ có thể mở ở thư mục khác so với lượt trước. Kiểm tra thư mục trước khi chạy công cụ, nhất là khi tiếp tục phiên trong Web.
- **Side chat.** Phiên side tạo bằng alpha.3 có thể hiện thành phiên con trong thanh bên Web khi chạy bản cầu. Dữ liệu phiên vẫn được giữ khi mở lại bằng alpha.3.
- **SQLite.** Bản cầu đọc phiên JSONL và alpha.3 mặc định ghi JSONL. Lộ trình schema 1 → 3 áp dụng riêng cho Session persistence SQLite từ các bản upstream trung gian đã bật backend này. SQLite dùng cho tìm kiếm Web và storage SQLite tổng quát có vòng đời riêng. Nếu canary bật Session SQLite, dừng ghi để sao lưu nhất quán cả cơ sở dữ liệu và các sidecar cần thiết, rồi diễn tập mở bản sao JSONL bằng cầu trước khi đổi kênh. Khi lùi, đối soát các lượt phát sinh sau thời điểm sao lưu.
- **Ghép đôi Web.** Alpha.3 có `remote-connection` với QR, các route `/pairing/*`, bước chủ phiên duyệt và cookie riêng. Đây là cơ chế của lõi Web, độc lập với hàng `web-ui-remote-web-ui` trong gói plugin. Pha B kiểm qua proxy thật với đúng bind của canary, gồm truy cập trước và sau đăng nhập, duyệt ghép đôi, cookie và Host/Origin. Nếu chính sách chỉ cho đăng nhập qua cổng ngoài, kiểm canary theo chính sách đó trước khi đổi kênh.

## Bot resume khi workspace đã chuyển

Sandbox trên cầu dùng thư mục gốc trong header làm ranh giới. Khi gốc mất
và workspace cuối trong log còn tồn tại, bot runner kiểm ở chế độ chỉ đọc,
trả `bridge_workspace_unavailable` và dừng trước khi resume. Thông báo giữ
ID phiên để người vận hành khôi phục thư mục gốc hoặc dùng lõi AHV. Khi cả
hai thư mục mất, runner trả `session_dir_missing`. Tính tương thích đọc/ghi
JSONL của cầu được kiểm riêng.
