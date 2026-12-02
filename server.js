require('dotenv').config();

const express = require('express');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const DATA_FILE = path.join(__dirname, 'tasks.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 100;
const rateLimitBuckets = new Map();
const MAX_TITLE_LENGTH = 200;
let mutationQueue = Promise.resolve();

app.disable('x-powered-by');

async function readTasks() {
  const contents = await fs.readFile(DATA_FILE, 'utf8');
  const tasks = JSON.parse(contents);
  if (!Array.isArray(tasks)) {
    throw new Error('Task data must be an array');
  }
  return tasks;
}

async function writeTasks(tasks) {
  await fs.writeFile(DATA_FILE, `${JSON.stringify(tasks, null, 2)}\n`, 'utf8');
}

function rateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  let bucket = rateLimitBuckets.get(key);

  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateLimitBuckets.set(key, bucket);
  }

  bucket.count += 1;
  res.set('RateLimit-Limit', String(RATE_LIMIT_MAX_REQUESTS));
  res.set('RateLimit-Remaining', String(Math.max(0, RATE_LIMIT_MAX_REQUESTS - bucket.count)));
  res.set('RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));

  if (bucket.count > RATE_LIMIT_MAX_REQUESTS) {
    res.set('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)));
    return res.status(429).json({ error: 'Too many requests. Try again later.' });
  }

  if (rateLimitBuckets.size > 10000) {
    for (const [ip, entry] of rateLimitBuckets) {
      if (entry.resetAt <= now) rateLimitBuckets.delete(ip);
    }
  }

  next();
}

app.use('/api', rateLimit);
app.use(express.json({ limit: '16kb' }));

function serializeMutation(operation) {
  const pending = mutationQueue.then(operation);
  mutationQueue = pending.catch(() => {});
  return pending;
}

app.get('/api/tasks', async (req, res) => {
  res.status(200).json(await readTasks());
});

app.post('/api/tasks', async (req, res) => {
  const title = req.body && req.body.title;
  if (typeof title !== 'string' || title.trim().length === 0 || title.trim().length > MAX_TITLE_LENGTH) {
    return res.status(400).json({
      error: `Title must be a non-empty string of at most ${MAX_TITLE_LENGTH} characters.`,
    });
  }

  const task = await serializeMutation(async () => {
    const tasks = await readTasks();
    const createdTask = { id: randomUUID(), title: title.trim(), completed: false };
    tasks.push(createdTask);
    await writeTasks(tasks);
    return createdTask;
  });
  res.status(201).json(task);
});

app.patch('/api/tasks/:id', async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'Provide a task update.' });
  }

  const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title');
  const hasCompleted = Object.prototype.hasOwnProperty.call(body, 'completed');
  if (!hasTitle && !hasCompleted) {
    return res.status(400).json({ error: 'Provide a title or completed value.' });
  }

  if (hasTitle && (typeof body.title !== 'string' || body.title.trim().length === 0 || body.title.trim().length > MAX_TITLE_LENGTH)) {
    return res.status(400).json({
      error: `Title must be a non-empty string of at most ${MAX_TITLE_LENGTH} characters.`,
    });
  }
  if (hasCompleted && typeof body.completed !== 'boolean') {
    return res.status(400).json({ error: 'Completed must be a boolean.' });
  }

  const result = await serializeMutation(async () => {
    const currentTasks = await readTasks();
    const task = currentTasks.find((item) => String(item.id) === req.params.id);
    if (!task) return { status: 404, body: { error: 'Task not found.' } };
    if (hasTitle) task.title = body.title.trim();
    if (hasCompleted) task.completed = body.completed;
    await writeTasks(currentTasks);
    return { status: 200, body: task };
  });
  res.status(result.status).json(result.body);
});

app.delete('/api/tasks/:id', async (req, res) => {
  const result = await serializeMutation(async () => {
    const tasks = await readTasks();
    const remainingTasks = tasks.filter((task) => String(task.id) !== req.params.id);
    if (remainingTasks.length === tasks.length) {
      return { status: 404, body: { error: 'Task not found.' } };
    }
    await writeTasks(remainingTasks);
    return { status: 200, body: { message: 'Task deleted successfully.' } };
  });
  res.status(result.status).json(result.body);
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

app.use(express.static(PUBLIC_DIR));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  if (error instanceof SyntaxError && error.status === 400 && Object.prototype.hasOwnProperty.call(error, 'body')) {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }

  if (error.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body is too large.' });
  }

  console.error('Request failed:', error.message);
  res.status(500).json({ error: 'Internal server error.' });
});

async function startServer() {
  try {
    await fs.access(DATA_FILE);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await fs.writeFile(DATA_FILE, '[]\n', { flag: 'wx' });
  }

  app.listen(PORT, () => {
    console.log(`Task Manager is running at http://localhost:${PORT}`);
  });
}

startServer().catch((error) => {
  console.error('Server startup failed:', error.message);
  process.exitCode = 1;
});
