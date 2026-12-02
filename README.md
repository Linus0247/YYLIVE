# Rắn Cute Auto v4.2

Ứng dụng web quét API qua máy chủ proxy (không bị chặn CORS) và tự động chạy nhiệm vụ Telegram Mini App (`@rancutekiemtien_bot/app`), hỗ trợ nhiều người dùng độc lập.

> **v4.2 — sửa lỗi "chỉ thấy nhiệm vụ kênh, tab Video trống".** Bộ quét giờ KHÔNG phụ thuộc
> vào một khuôn HTML duy nhất: nó nhặt mọi `taskId` trong HTML, trong JS (mảng/object nhiệm vụ),
> trong phản hồi `sync` (`task_<id>_done_today`), và gọi thử API danh sách nhiệm vụ của game.
> Mọi task tìm được đều hiện ở Bước 4 để bạn đưa sang bộ chạy video bằng một cú bấm.
>
> **v4.1 — đã bổ sung phần còn thiếu: NHIỆM VỤ VIDEO / QUẢNG CÁO.**
> Trước đây tool chỉ nhận thưởng được nhiệm vụ kênh (do_task). Nhiệm vụ xem video bị kẹt vì
> game yêu cầu "đã xem xong" mới cho nhận. Nay đã có bộ chạy riêng, tự dò đúng lệnh và
> tự xác minh lại số dư.

## Chia sẻ link web công khai (24/7, miễn phí)

### Cách 1: Render.com (khuyên dùng — 1 click từ GitHub)
1. Tải thư mục dự án lên một repository GitHub (có thể để Private hoặc Public).
2. Đăng nhập [render.com](https://render.com) → chọn **New +** → **Blueprint** (hoặc **Web Service**) và kết nối repository vừa tạo.
3. Render tự đọc sẵn file `render.yaml` (`npm ci && npm run build` → `npm start`) và cấp ngay link công khai `https://ran-cute-auto.onrender.com` để chia sẻ cho mọi người.

### Cách 2: Railway / Koyeb / Google Cloud Run (dùng Docker)
Dự án đã có sẵn `Dockerfile` multi-stage gọn nhẹ (`node:22-alpine`), chỉ cần trỏ tới repo GitHub là tự build và chạy trên cổng `$PORT`.

## Chạy trên máy cá nhân

### Linux / WSL / macOS
```bash
bash start.sh
```

### Windows
Nhấp đúp vào file `start.bat` hoặc chạy:
```cmd
npm install
npm run build
npm start
```

Mở trình duyệt tại **http://localhost:3000**.

---

# Nhiệm vụ Video (mới)

## Nó hoạt động thế nào

```
Bước 3: Quét game
   └─ đọc bảng nhiệm vụ + mã JS  →  tách riêng nhiệm vụ video
Bước 4: Nhiệm vụ Video
   ├─ (tuỳ chọn) mở link quảng cáo
   ├─ (tuỳ chọn) chờ N giây mô phỏng thời gian xem
   ├─ thử lần lượt: action=do_task → watch_ad → do_video_task → watch_video → …
   ├─ gặp câu trả lời "Chưa xem hết video" thì tự thử biến thể kế tiếp
   └─ gọi action=sync để XÁC MINH: cờ task_<id>_done_today + số dư mới
```

Điểm quan trọng: tool **không tin lời server trả về**. Sau khi nhận thưởng, nó đồng bộ lại
trạng thái game. Chỉ khi cờ `task_<id>_done_today = 1` (hoặc số dư tăng) thì mới báo
"Đã nhận thưởng". Còn lại báo "Chưa nhận được" kèm lý do từng lần thử để bạn biết chỗ tắc.

## Nếu tab Video vẫn không hiện nhiệm vụ (v4.2)

Bước 4 giờ có thêm khối **“Nhiệm vụ quét được trên game”** — liệt kê mọi taskId tìm thấy, kể cả
nhiệm vụ game chỉ render bằng JS. Cách xử lý theo thứ tự:

1. Quét lại game ở **Bước 3**. Nhật ký quét sẽ ghi rõ: `Nhận diện mù cấu trúc: N taskId (M nằm trong vùng video/quảng cáo)`.
2. Sang **Bước 4**:
   - Nhiệm vụ nào đúng là xem video/quảng cáo → bấm **“Chạy như video”** (hoặc **“Thêm tất cả”**).
   - Bấm **“Dò nhiệm vụ từ server”**: tool gọi thử các action đọc danh sách (`get_video_tasks`,
     `video_list`, `task_list`…) để lấy nhiệm vụ mà trang không in ra HTML. Khối “Chi tiết dò server”
     cho biết từng action trả gì.
3. Nếu cả hai cách đều không ra, nhập tay `taskId` ở ô **thêm thủ công** (taskId thường thấy trong
   Network của DevTools khi bấm vào nhiệm vụ video).

Bộ chạy video vẫn tự dò `action` (`do_task` → `watch_ad` → `do_video_task` → …) và xác minh lại
bằng `action=sync` trước khi báo đã nhận thưởng.

## Cách dùng (3 bước)

1. Chạy **Bước 1 → 2 → 3** như cũ (kết nối Telegram, lấy phiên Mini App, quét game).
2. Mở **Bước 4 — Nhiệm vụ Video**: danh sách nhiệm vụ video tự hiện ra kèm `taskId`.
3. Bấm **Chạy tất cả**. Muốn xem kỹ thì bấm **Chạy** ở từng nhiệm vụ, rồi bấm
   *Chi tiết N lần thử* để xem server trả gì.

Ô **Chạy kèm chế độ tự động** (mặc định bật): mỗi chu kỳ ở Bước 5, tool tự làm lại các nhiệm
vụ video còn thiếu. Hết nhiệm vụ thì thôi, không gọi lặp vô ích.

## Ba tuỳ chọn cần biết

| Tuỳ chọn | Nên chọn khi nào |
|---|---|
| **Chờ mô phỏng xem video** (0–30s) | Server game đếm thời gian xem. Nếu lần chạy đầu báo "chưa xem đủ lâu", đặt 15s rồi chạy lại. |
| **Mở link quảng cáo trước** | Nhiệm vụ có link Adsgram/Monetag và game ghi nhận lượt mở link. |
| **Chạy kèm chế độ tự động** | Muốn tool tự quay lại nhiệm vụ video mỗi chu kỳ. |

## Khi game đổi giao diện (không tự dò ra nhiệm vụ)

Bộ quét đọc tiêu đề nhiệm vụ có chữ *video / quảng cáo / ads / xem clip / watch* và link
thuộc mạng quảng cáo. Nếu game đổi cách hiển thị khiến tool không thấy, dùng ô
**Thêm nhiệm vụ video thủ công** ở cuối trang: nhập `taskId` (số nhiệm vụ trong game, ví dụ 7),
tên và link quảng cáo nếu có. Thêm xong bấm Chạy là được.

## Bảng tra lỗi nhanh

| Thông báo | Nguyên nhân thường gặp | Cách xử lý |
|---|---|---|
| `Chưa xem hết video` | Server đòi thời gian xem | Đặt "Chờ mô phỏng" 15s, bật "Mở link quảng cáo", chạy lại |
| `Nhiệm vụ không tồn tại` / `taskId không hợp lệ` | Sai taskId hoặc task đổi số | Quét lại game, hoặc xem taskId đúng trong game rồi thêm thủ công |
| `Đã làm hôm nay` | Nhiệm vụ đã xong | Không cần làm, tool tự bỏ qua |
| `Hết lượt xem video` | Mạng quảng cáo giới hạn số video/ngày | Đợi sang ngày, hoặc làm nhiệm vụ khác |
| HTTP 404 / 405 ở mọi lần thử | Endpoint nhận thưởng khác với `save_score.php` | Mở Bước 3, xem đường dẫn nào trả JSON, sửa URL trong "Thêm thủ công" |
| Server báo thành công nhưng số dư không tăng | Game cộng thưởng chậm | Bấm Đồng bộ lại ở Bước 3, xem cờ `task_<id>_done_today` |

## Ghi chú kỹ thuật

- Mọi request đi qua server (không lỗi CORS), có giới hạn tần suất theo IP.
- `initData` chỉ nằm trong RAM của server, không ghi ra đĩa, không gửi đi đâu khác.
- Nhiệm vụ video chạy lần lượt, nghỉ 800ms giữa các nhiệm vụ để tránh bị chặn.
- Mã nguồn phần mới: `server/videoTasks.ts` (bộ dò + chạy + xác minh),
  `src/components/VideoTasksView.tsx` (giao diện), route `POST /api/game/video-task/run`.

## Cấu trúc dự án

```
server.ts                     # Express: auth Telegram, proxy game, route nhiệm vụ video
server/gameScanner.ts         # Quét HTML/JS, dò endpoint, tách nhiệm vụ video
server/videoTasks.ts          # (mới) Dò nhiệm vụ video + chạy + xác minh
server/telegramService.ts     # Đăng nhập MTProto, lấy initData Mini App
server/ssrf.ts                # Chặn SSRF, fetch an toàn
src/components/VideoTasksView.tsx  # (mới) Giao diện nhiệm vụ video
src/App.tsx                   # Điều phối 5 bước + vòng chạy tự động
```
