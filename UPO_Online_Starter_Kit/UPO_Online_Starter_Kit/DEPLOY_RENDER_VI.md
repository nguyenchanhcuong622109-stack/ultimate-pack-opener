# UPO Online Preview – Hướng dẫn triển khai Render

> Đây là **bản preview/thử nghiệm**, chưa phải bản phát hành production cho cộng đồng lớn. Không nhập dữ liệu cá nhân nhạy cảm, không dùng tài khoản hoặc vật phẩm có giá trị thật.

## 1. Chuẩn bị GitHub

1. Tạo một repository mới trên GitHub, ví dụ `ultimate-pack-opener`.
2. Chọn public nếu muốn người khác có thể xem mã nguồn; nếu không muốn công khai mã, chọn private và cấp quyền cho Render.
3. Giải nén toàn bộ nội dung gói này và tải **các file bên trong** lên thư mục gốc của repository (đảm bảo `render.yaml`, `package.json`, `server.js` và `ultimate_pack_opener.html` nằm cùng cấp).
4. Commit các file lên nhánh `main`.

## 2. Tạo preview trên Render

1. Đăng nhập Render và kết nối tài khoản GitHub.
2. Chọn **New → Blueprint** rồi chọn repository UPO.
3. Render đọc `render.yaml`, tạo Node web service `ultimate-pack-opener-preview`.
4. Kiểm tra cấu hình: `npm install` / `npm start`, health check `/api/health`, region Singapore, plan Free.
5. Chỉ bấm deploy khi đã đọc và đồng ý giới hạn của gói Free.
6. Sau khi deploy thành công, mở URL `*.onrender.com` do Render cấp.

## 3. Kiểm tra sau deploy

- Mở `/` – phải thấy UPO.
- Mở `/api/health` – phải trả JSON có `ok: true` và version `13.0.0`.
- Mở `/robots.txt` và `/sitemap.xml` – kiểm tra phản hồi crawl metadata.
- Thử mở game trong cửa sổ riêng tư để kiểm tra save mới tách biệt khỏi save máy cá nhân.

## 4. Đưa lên Google Search

Sau khi có URL ổn định và xác minh quyền sở hữu trong Google Search Console:

1. Thêm property cho URL hoặc tên miền của UPO.
2. Xác minh quyền sở hữu.
3. Gửi `https://TEN-MIEN-CUA-BRO/sitemap.xml` trong mục Sitemaps.
4. Dùng URL Inspection để yêu cầu Google crawl trang chủ.

Google không đảm bảo lập chỉ mục ngay; việc crawl có thể mất vài ngày đến vài tuần và gửi sitemap không bảo đảm trang sẽ xuất hiện trong kết quả tìm kiếm.

## 5. Những việc còn thiếu trước khi mở public rộng rãi

- Thêm tài khoản người chơi và xác thực server-side.
- Chuyển save quan trọng sang cơ sở dữ liệu bền vững; hiện nhiều dữ liệu game lưu ở trình duyệt.
- Chuyển tournament persistence từ file cục bộ sang database.
- Thiết kế session/room store bền vững cho PvP, Co-op và Trading.
- Bổ sung bảo vệ abuse, moderation, backup/restore server-side và quy trình xóa tài khoản.
- Rà soát kỹ mọi endpoint trước khi mở cho người lạ trên Internet.

## 6. Cập nhật

Mỗi lần cập nhật game: tải phiên bản mới vào repository, commit lên `main`, sau đó kiểm tra deploy và endpoint health.
