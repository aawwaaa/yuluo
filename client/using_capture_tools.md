当系统安装了mark-shot:

capture使用如下指令:
```bash
mark-shot -r -t s --output /path/to/a/dir
```

fullscreen_capture:
```bash
mark-shot -f -t s --output /path/to/a/dir
```

待执行完成后检查/path/to/a/dir中是否出现图片，若出现则追加到光标位置

当系统安装了spectacle

capture:
```bash
spectacle -w -u -S -n -o /desired/output/path.png
```

fullscreen_capture:
```bash
spectacle -f -S -n -o /desired/output/path.png
```

检查/desired/output/path.png是否存在，若有则追加到光标位置
