---

title: GitHub Connection
summary: ใช้ GitHub App ที่คุณสร้างใน GitHub Grant ใช้สั่งเริ่ม workflow และอ่านว่าจบอย่างไร
related: [connections, action.executor]
---

สร้าง GitHub App ก่อน แล้วกรอก **Client ID** และ **Private key** (ทั้งไฟล์ `.pem`) ของแอปนั้น

แอปต้องมีสิทธิ์ระดับ repository **Actions: Read and write** และต้องติดตั้งใน repository ที่จะให้ Grant รัน workflow ถ้าเพิ่มสิทธิ์ภายหลัง เจ้าของของแต่ละบัญชีที่ติดตั้งแอปต้องกดอนุมัติ

ใช้ github.com ให้ปล่อย **API URL** และ **Web URL** ว่างไว้ กรอกเฉพาะ GitHub Enterprise Server ถ้าอยู่ในเครือข่ายภายใน ต้องอนุญาตด้วย `GRANT_EGRESS_ALLOW_PRIVATE` บนเซิร์ฟเวอร์ Grant ด้วย

**Webhook secret** ยังไม่ต้องใช้ เพราะ Grant ไม่ได้รับ webhook จาก GitHub แต่ไปถามสถานะของ Run จาก GitHub เอง

ปุ่ม **ทดสอบ Connection** จะเข้าสู่ระบบเป็นแอปนั้น แล้วบอกว่าติดตั้งอยู่ที่ไหนและรัน workflow ได้หรือไม่

**ตัวอย่าง:** ติดตั้งแอปใน `acme/web` แล้วให้ Action รัน `deploy.yml` ของ `acme/web` ผ่าน Connection นี้
