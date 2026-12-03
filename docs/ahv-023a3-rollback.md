# Lùi AHV CLI từ dsh 0.2.3-alpha.3 về bản cầu rc.3

- **Thư mục làm việc.** Bản cầu áp cả `working-directory/change` (công cụ đổi thư mục của rc.3) và `workspace-root/change` (đổi gốc dự án từ Host). Alpha.3 chỉ áp `workspace-root/change`. Sau khi lùi hoặc tiến lại, một phiên có sự kiện đổi thư mục cũ có thể mở ở thư mục khác so với lượt trước. Kiểm tra thư mục trước khi chạy công cụ, nhất là khi tiếp tục phiên trong Web.
- **Side chat.** Phiên side tạo bằng alpha.3 có thể hiện thành phiên con trong thanh bên Web khi chạy bản cầu. Dữ liệu phiên vẫn được giữ khi mở lại bằng alpha.3.
