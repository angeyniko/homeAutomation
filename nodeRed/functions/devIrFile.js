// Путь к файлу ИК-кодов (ir_codes.json рядом с devices.json или NR_IR_CODES_FILE) → «Чтение ИК-кодов».
// @include _common

msg.filename = irCodesFilePath();
msg.topic = 'irFile';
return msg;
