const TOOL_LABELS = new Map([
  ['memory.search', 'البحث في الذاكرة'],
  ['memory.list', 'استعراض الذاكرة'],
  ['memory.add', 'إضافة إلى الذاكرة'],
  ['memory.history', 'مراجعة سجل الذاكرة'],
  ['memory.delete', 'حذف من الذاكرة'],
  ['workspace.read', 'قراءة ملف'],
  ['workspace.list', 'استعراض الملفات'],
  ['workspace.search', 'البحث في الملفات'],
  ['project.audit', 'فحص المشروع'],
  ['project.propose_changes', 'اقتراح تغييرات'],
  ['project.execute_change', 'تنفيذ تغيير']
]);

const EVENT_PHASES = new Map([
  ['execution.step.started', 'running'],
  ['execution.step.completed', 'completed'],
  ['execution.step.failed', 'failed'],
  ['execution.retry.scheduled', 'retrying'],
  ['approval.challenge.persisted', 'waiting_approval'],
  ['execution.cancelled', 'cancelled']
]);

const TERMINAL_EVENTS = new Set([
  'execution.completed',
  'execution.failed',
  'execution.cancelled'
]);

const STEP_EVENTS = new Set([
  'execution.step.started',
  'execution.step.completed',
  'execution.step.failed',
  'execution.retry.scheduled'
]);

function projectProgress(event) {
  if (!event || typeof event !== 'object') return null;

  const phase = EVENT_PHASES.get(event.type);
  if (!phase) return null;

  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const hasStep = Object.prototype.hasOwnProperty.call(data, 'step');
  const step = hasStep ? data.step : null;
  const validStep = Number.isSafeInteger(step) && step >= 1;

  if ((hasStep && !validStep) || (STEP_EVENTS.has(event.type) && !validStep)) {
    return null;
  }

  const tool = typeof data.tool === 'string' ? data.tool : '';
  const toolLabel = TOOL_LABELS.get(tool) || 'أداة';
  const stepLabel = validStep ? ` — الخطوة ${step}` : '';

  let text;
  switch (event.type) {
    case 'execution.step.started':
      text = `جارٍ تنفيذ ${toolLabel}${stepLabel}`;
      break;
    case 'execution.step.completed':
      text = `اكتمل ${toolLabel}${stepLabel}`;
      break;
    case 'execution.step.failed':
      text = `تعذّر تنفيذ ${toolLabel}${stepLabel}`;
      break;
    case 'execution.retry.scheduled':
      text = `إعادة المحاولة لـ ${toolLabel}${stepLabel}`;
      break;
    case 'approval.challenge.persisted':
      text = 'التنفيذ ينتظر الموافقة';
      break;
    case 'execution.cancelled':
      text = 'تم إلغاء التنفيذ';
      break;
    default:
      return null;
  }

  return { type: 'progress', phase, step, text };
}

class ExecutionProgressHub {
  #channels = new Map();

  constructor({
    maxExecutions = 100,
    maxEventsPerExecution = 100,
    cleanupDelayMs = 60000
  } = {}) {
    if (!Number.isSafeInteger(maxExecutions) || maxExecutions < 1) {
      throw new TypeError('maxExecutions must be a positive safe integer');
    }
    if (!Number.isSafeInteger(maxEventsPerExecution) || maxEventsPerExecution < 1) {
      throw new TypeError('maxEventsPerExecution must be a positive safe integer');
    }
    if (!Number.isSafeInteger(cleanupDelayMs) || cleanupDelayMs < 0) {
      throw new TypeError('cleanupDelayMs must be a non-negative safe integer');
    }

    this.maxExecutions = maxExecutions;
    this.maxEventsPerExecution = maxEventsPerExecution;
    this.cleanupDelayMs = cleanupDelayMs;
  }

  get channelCount() {
    return this.#channels.size;
  }

  #channelKey(tenantId, executionId) {
    return JSON.stringify([tenantId, executionId]);
  }

  #clearCleanup(channel) {
    if (channel.cleanupTimer) {
      clearTimeout(channel.cleanupTimer);
      channel.cleanupTimer = null;
    }
  }

  #removeChannel(key, channel) {
    this.#clearCleanup(channel);
    if (this.#channels.get(key) === channel) this.#channels.delete(key);
  }

  #scheduleCleanup(key, channel) {
    this.#clearCleanup(channel);
    if (channel.subscribers.size || this.cleanupDelayMs === 0) {
      if (!channel.subscribers.size && this.cleanupDelayMs === 0) {
        this.#removeChannel(key, channel);
      }
      return;
    }

    channel.cleanupTimer = setTimeout(() => {
      this.#removeChannel(key, channel);
    }, this.cleanupDelayMs);
    channel.cleanupTimer.unref?.();
  }

  #getOrCreateChannel(key, tenantId, executionId) {
    let channel = this.#channels.get(key);
    if (channel) {
      this.#channels.delete(key);
      this.#channels.set(key, channel);
      this.#clearCleanup(channel);
      return channel;
    }

    while (this.#channels.size >= this.maxExecutions) {
      const oldest = this.#channels.entries().next().value;
      if (!oldest) break;
      this.#removeChannel(oldest[0], oldest[1]);
    }

    channel = {
      tenantId,
      executionId,
      buffer: [],
      subscribers: new Set(),
      cleanupTimer: null
    };
    this.#channels.set(key, channel);
    return channel;
  }

  publish({ tenantId, executionId, events } = {}) {
    if (typeof tenantId !== 'string' || !tenantId ||
        typeof executionId !== 'string' || !executionId ||
        !Array.isArray(events)) return 0;

    const key = this.#channelKey(tenantId, executionId);
    let delivered = 0;
    let terminal = false;

    for (const event of events) {
      try {
        if (TERMINAL_EVENTS.has(event?.type)) {
          terminal = true;
          if (event.type === 'execution.cancelled') {
            const projected = projectProgress(event);
            if (projected) {
              const channel = this.#getOrCreateChannel(key, tenantId, executionId);
              channel.buffer.push(projected);
              if (channel.buffer.length > this.maxEventsPerExecution) {
                channel.buffer.splice(0, channel.buffer.length - this.maxEventsPerExecution);
              }
              for (const subscriber of [...channel.subscribers]) {
                try {
                  subscriber({ ...projected });
                  delivered += 1;
                } catch {}
              }
            }
          }
          break;
        }

        const projected = projectProgress(event);
        if (!projected) continue;

        const channel = this.#getOrCreateChannel(key, tenantId, executionId);
        channel.buffer.push(projected);
        if (channel.buffer.length > this.maxEventsPerExecution) {
          channel.buffer.splice(0, channel.buffer.length - this.maxEventsPerExecution);
        }

        for (const subscriber of [...channel.subscribers]) {
          try {
            subscriber({ ...projected });
            delivered += 1;
          } catch {}
        }

        if (!channel.subscribers.size) this.#scheduleCleanup(key, channel);
      } catch {}
    }

    if (terminal) {
      const channel = this.#channels.get(key);
      if (channel) this.#removeChannel(key, channel);
    }

    return delivered;
  }

  subscribe({ tenantId, executionId } = {}, callback) {
    if (typeof tenantId !== 'string' || !tenantId ||
        typeof executionId !== 'string' || !executionId) {
      throw new TypeError('tenantId and executionId are required');
    }
    if (typeof callback !== 'function') {
      throw new TypeError('subscriber must be a function');
    }

    const key = this.#channelKey(tenantId, executionId);
    const channel = this.#getOrCreateChannel(key, tenantId, executionId);
    channel.subscribers.add(callback);

    for (const item of channel.buffer) {
      try {
        callback({ ...item });
      } catch {}
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      channel.subscribers.delete(callback);
      if (this.#channels.get(key) === channel && !channel.subscribers.size) {
        this.#scheduleCleanup(key, channel);
      }
    };
  }
}

module.exports = {
  projectProgress,
  ExecutionProgressHub
};
