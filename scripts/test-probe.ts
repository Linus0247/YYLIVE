import { probeTaskLists } from '../server/taskProbe.ts';
import { buildVideoTasks } from '../server/videoTasks.ts';

const seen: string[] = [];
const result = await probeTaskLists({
  pageOrigin: 'https://game.example.com',
  initData: 'x',
  authMode: 'form-init',
  syncUrl: 'https://game.example.com/api.php',
  actions: ['sync', 'do_task', 'get_video_tasks', 'claim_ads3_ach', 'video_list'],
  execute: async (params) => {
    const action = /action=([a-z_]+)/.exec(params.body || '')?.[1] || '';
    seen.push(action);
    const found =
      action === 'get_video_tasks' || action === 'video_list'
        ? { ok: true, data: { tasks: [
            { task_id: 501, title: 'Xem video quảng cáo', url: 'https://adsgram.ai/x', reward: 5000 },
            { task_id: 502, title: 'Tham gia kênh', url: 'https://t.me/x' },
          ] } }
        : { ok: true, data: { balance: 1 } };
    return {
      ok: true,
      appOk: true,
      status: 200,
      isJson: true,
      json: found,
      textPreview: JSON.stringify(found),
      durationMs: 1,
    };
  },
});

console.log('actions gọi thử:', seen.join(', '));
console.log('tìm được:', result.tasks.map((t) => `${t.taskId}:${t.title}:${t.videoHint ? 'V' : '.'}`).join(' | '));
console.log(
  'video build:',
  buildVideoTasks({ pageOrigin: 'https://game.example.com', syncPath: '/api.php', candidates: result.tasks })
    .map((t) => `${t.taskId}:${t.title}`)
    .join(' | '),
);
