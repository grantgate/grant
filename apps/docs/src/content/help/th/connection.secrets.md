---

title: Secret ของ Connection
summary: ค่าที่ Grant เก็บแบบปิดผนึก บันทึกแล้วจะไม่แสดงอีก ได้แค่แทนที่หรือลบ
related: [secret.name, connections]
---

หลังบันทึก หน้านี้แสดงชื่อ Secret เวอร์ชัน fingerprint สั้น ๆ และเวลาที่ตั้งค่า แต่ไม่แสดงค่า

จะเปลี่ยนค่าก็พิมพ์ค่าใหม่ ปล่อยช่องว่างไว้เพื่อคงค่าเดิม Secret ที่ Connection ชนิดนั้นไม่ได้บังคับให้มี ลบออกได้

การเปลี่ยนที่อยู่บางอย่างต้องพิมพ์ Secret ใหม่ ได้แก่ base URL ของ HTTP Connection และ API URL ของ GitHub Enterprise Server จะได้ไม่มีใครส่ง Secret ที่ตัวเองอ่านไม่ได้ไปยังที่อยู่ของตัวเอง

HTTP และ Google Chat Connection เก็บ Secret ตามชื่อที่คุณตั้งเองได้ด้วยปุ่ม **เพิ่ม Secret อีกอัน** ชื่อใช้ตัวพิมพ์ใหญ่ ตัวเลข และ `_` โดยขึ้นต้นด้วยตัวอักษร แล้ว Action กับ Channel เรียกใช้ด้วยชื่อนั้น

โปรเจกต์เก็บค่าของตัวเองตามชื่อได้ที่หน้า Variable และ Secret ของโปรเจกต์ สำหรับ HTTP Connection ซึ่ง Run ของโปรเจกต์จะใช้ค่านั้นแทน และสำหรับ Google Chat Connection คือที่อยู่ webhook ของตัวเองซึ่ง Channel ของโปรเจกต์จะโพสต์ไป การเปลี่ยน base URL ของ HTTP Connection จะลบค่าเหล่านั้นหลังถามคุณก่อน และการลบ Connection จะลบค่าเหล่านั้นไปด้วย

**ตัวอย่าง:** เพิ่ม `DEPLOY_TOKEN` ใน HTTP Connection แล้วเขียน `{{ secrets.DEPLOY_TOKEN }}` ใน header ของ Action
