# NRO Res Tool (GitHub Actions & Web Studio)

Công cụ kéo tài nguyên (`ImgSources`, `ImgByName`, `Icon`, `BgItem`, `Effect`, `Monster`) từ mọi server Ngọc Rồng Online (NRO) sử dụng cùng giao thức TCP, hỗ trợ **chạy trực tiếp trên GitHub** (qua **GitHub Actions** + **Web UI**) cũng như chạy local và xem/lọc/xuất file ZIP ngay trên trình duyệt.

## Tính năng chính

- **Tương thích giao thức 100% với `NroResTool.exe`**:
  - Bắt tay key XOR (`CMD -27`), mã hoá luồng đọc/ghi, gói tin lớn 3 byte, Modified UTF-8.
  - Kéo đủ 2 chế độ: **Session** (không cần tài khoản) và **Account** (tự động thử danh sách version `2.4.7` → `2.5.1` → `2.6.1` → `2.7.9`).
  - Kéo đa luồng (`x1..x4`, nhiều session song song mỗi zoom), tự kết nối lại và **tiếp tục đúng ID còn thiếu** khi rớt mạng.
  - Tự dò `ImgByName` (`mount_`, `aura_`, `set_eff_`, `hat_sau_`, `Skills_`, `banner_`, `log_`) + danh sách tên tuỳ chỉnh.
  - Hỗ trợ `Monster` (`DataMonster_*`, `ImageMonster_*.png`, `frameHT_NEWBOSS_*`).
- **Chạy trực tiếp trên GitHub Actions**:
  - Chạy trên runner đám mây của GitHub, đóng gói kết quả thành **Artifact ZIP** (`nro-res-<run_number>.zip`) và xuất bảng thống kê trực tiếp trong Job Summary.
- **Web UI (`index.html`) — Kho Res & Lọc ZIP**:
  - Kích hoạt & theo dõi GitHub Actions ngay từ trình duyệt (với Fine-grained PAT).
  - Kéo trực tiếp server `127.0.0.1` / LAN qua **WebSocket-to-TCP Bridge** (`bridge/nro-bridge.mjs`) với xem trước sprite trực tiếp.
  - Kéo thả file `.zip` tải từ GitHub Actions hoặc thư mục `res/` để xem ảnh sắc nét (`pixelated`), xem mã Hex `DataMonster_*`, lọc theo Zoom / Loại / ID hoặc dải ID (`100-500`), và xuất lại file `.zip` đã lọc.

## Cách sử dụng

### 1. Chạy trực tiếp trên GitHub (không cần cài gì trên máy)

1. Mở repository trên GitHub → chọn tab **Actions** → chọn workflow **Kéo Res NRO (GitHub Actions)**.
2. Bấm **Run workflow**, nhập:
   - `host`: IP hoặc domain server NRO public (VD: `sv.example.com`).
   - `port`: mặc định `14445`.
   - `mode`: `session` hoặc `account` (nếu chọn `account`, nhập `username` và `password` — mật khẩu được che tự động bằng `::add-mask::` trong log).
   - `zooms`, `types`, `ranges`, `img_names`, `advanced`.
3. Chờ chạy xong rồi tải file `nro-res-<số>.zip` ở mục **Artifacts**.
4. Mở Web UI (`index.html`) → tab **Kho Res & Lọc ZIP** → kéo thả file ZIP vừa tải để xem và lọc xuất lại.

### 2. Chạy Web UI + Bridge trên máy (hỗ trợ cả `127.0.0.1` / LAN)

Yêu cầu **Node.js 20+** (không cần `npm install` thêm bất kỳ gói nào):

```bash
# Khởi chạy cả Web UI lẫn WS-TCP Bridge trên http://127.0.0.1:8080
npm run serve
```

Hoặc chỉ bật Bridge để kết nối từ trang Web UI trên GitHub Pages (`ws://127.0.0.1:14446`):

```bash
npm run bridge
```

### 3. Chạy CLI trực tiếp (Terminal / GitHub Codespaces)

```bash
node cli/nro-res.mjs \
  --host sv.example.com \
  --port 14445 \
  --mode session \
  --zooms 1,2,3,4 \
  --types ImgSources,ImgByName,Icon,BgItem,Effect,Mob \
  --ranges icon:0-18000,bgItem:0-400,effect:0-1100,mob:0-120 \
  --out ./res \
  --zip ./nro-res.zip
```

## Cấu trúc dự án

- `.github/workflows/pull-res.yml`: Workflow GitHub Actions kéo res và upload artifact.
- `shared/nro-protocol.js`: Lõi giao thức NRO (Reader, Writer, Session XOR, Puller, StorePaths) chạy chung cho cả Browser và Node.js.
- `shared/zip.js`: Trình đọc/ghi ZIP thuần JS hỗ trợ UTF-8, Store/Deflate và ZIP64.
- `cli/nro-res.mjs`: Công cụ dòng lệnh kéo res & tạo báo cáo.
- `cli/serve.mjs`: Server local phục vụ Web UI + WS Bridge.
- `bridge/nro-bridge.mjs`: Cầu nối WebSocket ↔ TCP thuần Node.js.
- `index.html`, `styles.css`, `app.js`: Giao diện Web Studio.
- `tests/`: Mock server NRO & bộ kiểm thử tự động (`npm test`).

## Kiểm thử

```bash
npm test
```
