---

title: รออนุมัติ
summary: การเปลี่ยนที่อาจกระทบ Environment ที่ Protected ต้องมีคนที่สองอนุมัติก่อน Publish
related: [revision.publish, environment.protected]
---

นับเมื่อการเปลี่ยนแตะ Environment ที่ [Protected](environment.protected) Action ที่รันในนั้น Rule ที่พูดถึง Action เหล่านั้น หรือ Release type ที่ Action เหล่านั้นปล่อย ถ้า Action แบบนั้นมี Release type ที่ปล่อย การเพิ่มหรือลบ Release type ใดก็ตาม หรือการแก้ว่าชนิดไหนรับ tag ใด ก็นับด้วย

ถ้ามี Environment ที่ Protected การแก้ Channel routing หรือการ์ด ก็นับ รวมถึงการเปลี่ยน Channel เริ่มต้นหรือ time zone ถ้ามี Action ที่รันใน Environment แบบนั้นได้ การแก้ Variable Secret source หรือ slug ของโปรเจกต์ก็นับด้วย

คนอื่นที่ Publish ได้ (Builder, Project admin, เจ้าของ หรือผู้ดูแล) จะอนุมัติ หรือส่งกลับพร้อมบอกว่าต้องแก้อะไร คนที่แก้หรือส่งฉบับร่างอนุมัติเองไม่ได้ และปิดกฎนี้ไม่ได้ โปรเจกต์จึงต้องมีคนที่ Publish ได้อย่างน้อยสองคน

ระหว่างรอจะแก้ฉบับร่างไม่ได้ ปุ่ม **ถอนกลับมาแก้** ดึงกลับมาแก้ การอนุมัติต้องยืนยันด้วย [passkey](access.passkeys)

**ตัวอย่าง:** คุณเพิ่มจำนวนอนุมัติของ Production จาก 1 เป็น 2 เพื่อนร่วมทีมอ่านการเปลี่ยนแล้วกดอนุมัติ
