// Agent-facing dispatch operations. Only the separate signed-in browser decision page authorizes start.
import { z } from 'zod';

export function registerDispatchTools({tool,project}) {
  const receiver = z.string().uuid();
  const delivery = {id:z.string().uuid(),receiver};
  tool('cloister_inbox','读取当前成员发送到这个接收端的派单通知，以及本人确认后发给该端的开始事件。',
    {receiver}, ({receiver}) => project('GET','/v1/project/dispatch/inbox?receiver='+encodeURIComponent(receiver)));
  tool('cloister_delivery_ack','接收端展示或成功入队后确认收到通知。此操作不会批准或启动任务。',
    {...delivery,phase:z.enum(['offer','start'])}, ({id,...data}) => project('POST','/v1/project/dispatch/'+id+'/ack',data));
  tool('cloister_task_claim','由本人确认时选定的接收端领取这一代任务的执行内容。尚未确认、改派或已撤回均会拒绝。',
    delivery, ({id,receiver}) => project('POST','/v1/project/dispatch/'+id+'/claim',{receiver}));
  tool('cloister_task_report','选定的执行端回报已领取任务的实际结果。',
    {...delivery,state:z.enum(['completed','failed']),summary:z.string().trim().min(1).max(16000)},
    ({id,...data}) => project('POST','/v1/project/dispatch/'+id+'/report',data));
}
