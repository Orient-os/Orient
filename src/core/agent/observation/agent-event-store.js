const { applyEventDataPolicy } = require('../../security/event-data-policy');

class AgentEventStore {
  constructor() {
    this.events = [];
  }

  append(event) {
    if (!event || !event.type) {
      throw new TypeError('Invalid agent event');
    }

    const stored = {
      ...event,
      data: applyEventDataPolicy(event.type, event.data || {})
    };
    this.events.push(stored);

    return stored;
  }

  list({ executionId = null, goalId = null, tenantId = null, type = null } = {}) {
    return this.events.filter((event) => {
      if (executionId && event.executionId !== executionId) {
        return false;
      }

      if (goalId && event.goalId !== goalId) {
        return false;
      }

      if (tenantId && event.data?.tenantId !== tenantId) {
        return false;
      }

      if (type && event.type !== type) {
        return false;
      }

      return true;
    });
  }

  clear() {
    this.events = [];
  }
}

module.exports = AgentEventStore;
