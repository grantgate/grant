---

title: Google Chat Connection
summary: โพสต์การ์ดไป Google Chat ในนามของ Chat app หรือผ่าน incoming webhook อย่างเดียว
related: [channel.mode, channel.target]
---

ตั้งค่าได้สองแบบ

**incoming webhook อย่างเดียว** ไม่ต้องตั้งค่าและไม่ต้องมี key เพิ่ม URL ของ webhook ของแต่ละ space เป็น secret ด้วยชื่อที่ Channel ระบุ Connection จะขึ้นว่า **ทำงานได้ แต่มีปัญหา** เพราะส่วนที่ขาดใช้กับปุ่มและการตอบกลับเท่านั้น โปรเจกต์เก็บที่อยู่ webhook ของตัวเองด้วยชื่อแบบนี้ในหน้า Secret ได้ด้วย และจะใช้ของโปรเจกต์ก่อนของ Connection

**Chat app** ต้องมี Google Chat app ที่ตั้งค่าไว้ใน Google Cloud แล้ว

- **Signer** คือ Service Account Email ในหน้าตั้งค่า Chat API ถ้าเป็น Chat app ที่ไม่ใช่ add-on ใช้ `chat@system.gserviceaccount.com` และต้องกรอก **Audiences** เป็นเลขโปรเจกต์ของ Cloud ด้วย
- **Service account key** คือ JSON key ของบัญชีที่ใช้โพสต์ หรือใช้ PEM key ก็ได้ โดยกรอก **Service account email** ด้วย
- **Endpoint URL** แสดงในหน้านี้หลังเพิ่ม Connection แล้ว นำไปใส่ใน Chat app เพื่อให้การกดปุ่มมาถึง Grant โดย Google ต้องเข้าถึงได้ผ่าน https

ต้องเพิ่มแอปเข้าทุก space ที่จะโพสต์ด้วย

**ตัวอย่าง:** Connection ที่มี secret `RELEASE_HOOK_URL` ของ space ของทีม และ Channel ที่โพสต์ไปที่นั่นผ่าน webhook
