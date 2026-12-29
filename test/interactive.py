"""Run an isolated local CLI comparison in a temporary terminal."""
import fcntl, os, pty, re, select, signal, struct, sys, termios, time

pid, fd = pty.fork()
if not pid:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 45, 150, 0, 0))
    os.environ['TERM'] = 'xterm-256color'
    os.execvp('codex',['codex','--no-daemon','--sandbox','danger-full-access','--no-alt-screen','--model',sys.argv[1],sys.argv[2]])

end = time.monotonic() + 35
screen = ''
try:
    while time.monotonic() < end:
        if not select.select([fd], [], [], .25)[0]:
            continue
        try:
            data = os.read(fd,65536)
        except OSError:
            break
        if b'\x1b[6n' in data:
            os.write(fd,b'\x1b[1;1R')
        screen=(screen+re.sub(r'\x1b\[[0-9;?<>:]*[a-zA-Z]','',data.decode(errors='ignore')))[-5000:]
        if os.path.exists(os.path.join(os.environ['HOME'],'complete')):
            time.sleep(.8)
            break
finally:
    os.kill(pid, signal.SIGTERM)
    os.close(fd)
    os.waitpid(pid,0)
if not os.path.exists(os.path.join(os.environ['HOME'],'complete')):
    print(re.sub(r'[^ -~]', '', screen)[-800:], file=sys.stderr)
    sys.exit(1)
