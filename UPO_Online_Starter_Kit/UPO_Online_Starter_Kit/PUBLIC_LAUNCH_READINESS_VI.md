# UPO 13.0.0 – Public Launch Readiness

## Những gì đã xác minh trong gói

- Node.js server dùng built-in modules, không có dependency runtime bên ngoài.
- `npm start` chạy `node server.js`.
- `PORT` đọc từ biến môi trường; bind `0.0.0.0` phù hợp web service.
- GET `/` phục vụ file game; GET `/api/health` trả health JSON.
- Có cấu hình Render Blueprint dành cho preview.
- Metadata trang được bổ sung; server có `/robots.txt` và `/sitemap.xml`.

## Rủi ro / giới hạn hiện tại

1. `server.js` vốn được xây cho LAN; file có ghi chú không bật port forwarding/không chia sẻ ra Internet. Bản này không tự biến backend thành hệ thống public multiplayer an toàn.
2. Room PvP, Co-op và Trade đang giữ trong RAM. Server restart hoặc sleep sẽ làm mất phòng đang hoạt động.
3. Tournament ghi vào `tournaments.v10.json` trên filesystem cục bộ. Render Free có filesystem ephemeral, nên dữ liệu file này có thể mất khi service restart, spin down hoặc redeploy.
4. Save phần lớn ở localStorage/browser; chưa có tài khoản đồng bộ giữa thiết bị.
5. Redeem/gift và các kinh tế trong client không phải hệ thống xác thực tập trung chống gian lận.
6. Render Free web service sleep sau 15 phút không có inbound traffic; lần truy cập tiếp theo có thể cần khoảng một phút để khởi động lại. Free không phải lựa chọn production.
7. Chưa kiểm thử tải, bảo mật công khai, LAN qua Internet hoặc hoạt động nhiều người dùng đồng thời.

## Kết luận

**Phù hợp:** preview riêng tư/nhóm nhỏ để thử link và phản hồi giao diện.

**Chưa phù hợp:** phát hành rộng rãi như game online có tài khoản, tiến trình/thẻ có giá trị, leaderboard cạnh tranh hoặc multiplayer bền vững.

Không đưa dữ liệu thật hoặc thông tin cá nhân vào môi trường preview.
