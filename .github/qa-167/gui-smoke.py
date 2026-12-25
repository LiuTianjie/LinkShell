import sys,tempfile,pathlib,subprocess,time,json,socket,os
R=pathlib.Path(sys.argv[1]);
import fcntl
lockfile=(R/'gui-test.lock').open('a');fcntl.flock(lockfile,fcntl.LOCK_EX)
if (R/'gui-verified').exists():sys.exit(0)
app=pathlib.Path((R/'outbase').read_text().strip())/'arm64/LinkShell.app'; home=pathlib.Path.home()/'.linkshell';assert os.environ.get('GITHUB_ACTIONS')=='true' and not home.exists(),'requires a pristine disposable CI user'; home.mkdir(mode=0o700);(home/'config.json').write_text('{"gateway":"off","hostMode":"app"}');env=dict(os.environ); probe=str(R/'gui-probe');events=[];gui=None;conn=None
state=lambda:json.loads(subprocess.check_output([probe,str(app)]));
def wait(fn,why,secs=30):
 end=time.monotonic()+secs
 while time.monotonic()<end:
  rows=state(); result=fn(rows)
  if result:return result
  time.sleep(.3)
 for x in rows: subprocess.run(['ps','-ww','-p',str(x['pid']),'-o','pid=,comm=,args='],check=False)
 raise Exception(why+': '+str(rows))
def launch(new=False,extra=None):
 # On this disposable Mac, use Finder's actual production home and profile for every reopen.
 subprocess.run(['open',*(['-n'] if new else []),'-a',str(app),*(['--args',*extra] if extra else [])],check=True,timeout=15,env=env)
def regular(rows):return [x for x in rows if x['policy']==0]
def visible(rows):
 v=regular(rows);return v[0] if len(v)==1 and v[0]['windows'] else None
sid=tempfile.TemporaryDirectory(dir='/private/tmp',prefix='ls-gui-'); server=socket.socket(socket.AF_UNIX);sockfile=sid.name+'/h.sock';server.bind(sockfile);server.listen(1);server.settimeout(15)
try:
 assert not state(),'candidate already running';launch(True,['--connect',sockfile]);conn,_=server.accept();initial=wait(lambda r:r if len(r)>=1 and not regular(r) else None,'helper-only start');events.append(['helper-only',initial]);launch(True);gui=wait(visible,'first GUI');pid=gui['pid'];events.append(['first-gui',gui]);
 for i in range(10):
  launch();now=wait(visible,'reopen %d'%i);assert now['pid']==pid;events.append(['reopen',i,now]);
 time.sleep(4);before=wait(visible,'visible before close');subprocess.run(['screencapture','-x','-l',str(before['windows'][0]),str(R/'before-close.png')],check=True);subprocess.run([probe,str(app),'close-window',str(pid)],check=True);closed=wait(lambda r: r if any(x['pid']==pid and not x['windows'] for x in r) and not any(x['windows'] for x in regular(r)) else None,'Cmd+W');events.append(['closed',closed]);launch();restored=wait(visible,'restore GUI');assert restored['pid']==pid;events.append(['restored',restored]);wid=restored['windows'][0];subprocess.run(['screencapture','-x','-l',str(wid),str(R/'candidate-window.png')],timeout=10,check=True)
 cli=str(app/'Contents/MacOS/linkshell-cli');subprocess.run([cli,'desktop','--action','start'],check=True,capture_output=True,env=env,timeout=90);snap=json.loads(subprocess.check_output([cli,'desktop','--action','snapshot'],env=env,timeout=45));assert snap['machine']['hostVersion']=='0.10.167';print('isolated GUI singleton, Cmd+W reopen and running Host verified',flush=True);(R/'gui-verified').touch()
finally:
 if conn:conn.close()
 server.close();sid.cleanup()
 for x in regular(state()):subprocess.run([probe,str(app),'quit',str(x['pid'])],timeout=10)
 if (home/'host.pid').exists():subprocess.run([str(app/'Contents/MacOS/linkshell-cli'),'host','stop'],env=env,capture_output=True,timeout=30)
 (R/'gui-log.json').write_text(json.dumps(events,indent=2))
