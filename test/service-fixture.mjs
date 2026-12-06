import http from 'node:http';
import {once} from 'node:events';

export async function listen(server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return server.address().port;
}
export function call(port,host,path,body,headers={}) {
  return new Promise((resolve,reject)=>{
    const req=http.request({hostname:'127.0.0.1',port,path,method:'POST',headers:{host,'content-type':'application/json',...headers}},res=>{
      const chunks=[];
      res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks))}));
    });
    req.on('error',reject);
    req.end(body);
  });
}
export async function close(server) {
  const done=once(server,'close');
  server.close();
  await done;
}
