import { collectFromJsonPayload, collectTaskCandidates, collectTaskIdsFromSync, type TaskCandidate } from '../server/taskHints.ts';
import { buildVideoTasks } from '../server/videoTasks.ts';

function run(name: string, code: string, baseUrl: string, sync: Record<string, unknown> = {}) {
  const sink = new Map<string, TaskCandidate>();
  collectTaskCandidates(code, baseUrl, sink);
  collectTaskIdsFromSync(sync, sink);
  const candidates = Array.from(sink.values());
  const video = buildVideoTasks({
    pageOrigin: 'https://game.example.com',
    syncPath: '/api.php',
    candidates,
    syncData: sync,
    actions: ['sync', 'do_task', 'get_tasks'],
  });
  console.log(`\n=== ${name} ===`);
  console.log('candidates:', candidates.map((c) => `${c.taskId}:${c.title ?? '-'}:${c.videoHint ? 'V' : '.'}`).join(' | '));
  console.log('video tasks:', video.map((t) => `${t.taskId}:${t.title}:${t.kind}`).join(' | ') || '(none)');
}

run(
  'kiểu cũ: task-title + task-prog',
  `<div class="task-title">Xem video nhận thưởng <span id="task-prog-12">0/10</span></div>
   <div class="task-title">Theo dõi kênh <span id="task-prog-1">0/1</span></div>
   <script>const dailyTaskUrls = {1: "https://t.me/kenh1", 12: ""};</script>`,
  'https://game.example.com/index.php',
);

run(
  'kiểu mới: data-task-id + data-type',
  `<div class="task-row" data-task-id="105" data-type="video"><span class="t">Xem video quảng cáo +5000</span></div>
   <div class="task-row" data-task-id="106" data-type="channel"><span class="t">Tham gia kênh</span></div>`,
  'https://game.example.com/index.php',
);

run(
  'render bằng JS: mảng object',
  `<script>
     const videoTaskList = [{ id: 201, title: "Xem video nhận 2000 xu", url: "https://adsgram.ai/reward?block=1" }];
     const taskList = [{ taskId: 202, name: "Nhiệm vụ mời bạn" }];
     function go(){ doTask(203); }
   </script>`,
  'https://game.example.com/index.php',
);

run(
  'chỉ có cờ trong sync',
  `<div id="app"></div>`,
  'https://game.example.com/index.php',
  { balance: 100, task_301_done_today: 0, task_302_done_today: 1, task_1_done_today: 0 },
);

const sink = new Map<string, TaskCandidate>();
collectFromJsonPayload(
  { ok: 1, data: { tasks: [{ task_id: 401, title: 'Xem video quảng cáo thưởng lớn', url: 'https://monetag.com/x' }] } },
  'https://game.example.com',
  sink,
);
console.log('\n=== API JSON ===');
console.log(Array.from(sink.values()));
