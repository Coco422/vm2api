import { nodeSession, vmNodeId } from './placement.mjs'
import { execCapture, inspectContainerOrNull, localDocker } from './docker-remote.mjs'

const oldKernel = '25cd83e35466d914d109c627d10a6e6e88bb4e8df1e3f9288dc0dcc18ae108ca'
const probe = String.raw`
import hashlib,json,os,sys
from pathlib import Path
want=json.loads(sys.argv[1]);binary=sys.argv[2];out=[]
def start(pid):return (Path('/proc')/str(pid)/'stat').read_text().rsplit(')',1)[1].split()[19]
init=start(1);todo=[1];seen=set()
while todo:
 pid=todo.pop()
 if pid in seen:continue
 seen.add(pid);p=Path('/proc')/str(pid)
 try:
  for f in (p/'task').glob('*/children'):todo.extend(int(x)for x in f.read_text().split())
  began=start(pid)
  for line in (p/'maps').read_text().splitlines():
   x=line.split(None,5)
   if len(x)!=6 or 'x' not in x[1] or x[5].removesuffix(' (deleted)')!=binary:continue
   major,minor=(int(v,16)for v in x[3].split(':'));identity=[major,minor,int(x[4])]
   row={'pid':pid,'start':began,'mapping':identity,'init_start':init}
   if want:
    if all(row[k]==want[k] for k in row):row['sha256']=want['sha256'];out.append(row)
   elif not x[5].endswith(' (deleted)'):
    with (p/'root'/binary.lstrip('/')).open('rb')as f:
     s=os.fstat(f.fileno())
     if [os.major(s.st_dev),os.minor(s.st_dev),s.st_ino]!=identity:continue
     digest=hashlib.sha256()
     for chunk in iter(lambda:f.read(1048576),b''):digest.update(chunk)
     row['sha256']=digest.hexdigest()
    if start(pid)==began:out.append(row)
   break
 except (FileNotFoundError,ProcessLookupError,PermissionError):continue
assert len(out)==1 and start(1)==init
print(json.dumps(out[0]))
`

// A renamed payload pathname alone cannot prove which ELF the old kernel runs.
// Bind the exception to its executable mapping, PID start time and Docker generation.
export async function proveLegacyWrapIdleKernel(vm, before, expected = null) {
  try {
    if (!/^[a-f0-9]{64}$/.test(before?.id)) return null
    const docker = vm.node_id ? (await nodeSession(vmNodeId(vm))).docker : localDocker()
    const first = await inspectContainerOrNull(docker, before.id)
    if (
      first?.Id !== before.id ||
      !first.State?.Running ||
      first.State.Paused ||
      first.Config?.Labels?.['kin.vm.id'] !== vm.id ||
      (expected && first.State.StartedAt !== expected.container_started)
    )
      return null
    const binary = vm.node_id ? '/opt/kin-live/kin-kernel.bin' : '/home/kincli/.kin/kin-kernel.bin'
    const result = await execCapture(docker, before.id, ['python3', '-c', probe, JSON.stringify(expected), binary], {
      maxOutputBytes: 4096,
    })
    if (result.exitCode !== 0) return null
    const row = JSON.parse(result.stdout)
    const last = await inspectContainerOrNull(docker, before.id)
    if (
      last?.Id !== before.id ||
      !last.State?.Running ||
      last.State.Paused ||
      last.State.StartedAt !== first.State.StartedAt ||
      row.sha256 !== oldKernel
    )
      return null
    return { ...row, container_started: first.State.StartedAt }
  } catch {
    return null
  }
}
