const EnvironmentChecker = require('./environment-checker');
const NotificationManager = require('./notification-manager');
const { heartbeatLog, setHeartbeatLoggingEnabled } = require('./logger-config');
const fs = require('fs');

// 心跳监控间隔：默认60秒，可配范围钳制在10秒~5分钟
const MIN_HEARTBEAT_INTERVAL = 10000;
const MAX_HEARTBEAT_INTERVAL = 300000;
const DEFAULT_HEARTBEAT_INTERVAL = 60000;

// 问题分类的中文展示名（用于恢复通知文案）
const ISSUE_CATEGORY_LABELS = {
    scheduler: '调度器',
    script_missing: '任务与脚本',
    system_resources: '系统资源',
    environment_failure: '环境依赖',
    heartbeat_failure: '心跳检查'
};

// 同类恢复通知去抖窗口：默认 5 分钟。
// 心跳最短 10 秒、最长 5 分钟一轮，5 分钟窗口足以吃掉“坏了→好了”的抖动，
// 又不会让真正的新一轮恢复长时间收不到通知，也与 NotificationManager 既有去重窗口一致。
const DEFAULT_RECOVERY_NOTIFY_DEBOUNCE = 5 * 60 * 1000;

// 通知未送达日志的节流窗口：同一问题实例（故障通知按实例键、恢复通知按类别）
// 10 分钟内最多写一条“未送达”warn。只节流日志，通知本身每轮照常尝试、永不放弃
// （托盘恢复后下一轮立即补发）—— 刷日志比丢通知轻得多
const NOTIFY_LOG_THROTTLE_MS = 10 * 60 * 1000;

// 问题类别 -> 对应的故障通知类型。
// 恢复通知送达后据此清理故障通知的去重记录，保证“已恢复”之后再次发生的故障
// 不会被 NotificationManager 的 5 分钟去重静默吞掉
const ISSUE_CATEGORY_FAILURE_TYPES = {
    scheduler: ['scheduler_failure', 'scheduler_check_failed'],
    script_missing: [
        'task_script_unlinked',
        'script_missing',
        'script_check_timeout',
        'script_unreachable',
        'task_check_failed'
    ],
    system_resources: ['resource_memory_high', 'resource_check_failed'],
    environment_failure: ['environment_check_failed', 'environment_failure'],
    heartbeat_failure: ['heartbeat_failure']
};

/**
 * 心跳监控器 - 定期检查系统健康状态
 */
class HeartbeatMonitor {
    constructor(taskScheduler, tray = null) {
        this.taskScheduler = taskScheduler;
        this.tray = tray;

        // 初始化组件
        this.environmentChecker = new EnvironmentChecker();
        this.notificationManager = new NotificationManager(tray);
        this.logger = heartbeatLog;

        // 配置参数
        this.interval = DEFAULT_HEARTBEAT_INTERVAL; // 60秒间隔
        this.failureThreshold = 3; // 3次失败阈值
        this.isRunning = false;
        this.isChecking = false;
        this.checkWaiters = [];
        this.intervalId = null;
        this.pathCheckTimeout = 3000;
        this.pathCheckConcurrency = 4;
        this.fileAccess = fs.promises.access.bind(fs.promises);
        this.activeFileAccesses = 0;
        this.fileAccessWaiters = [];

        // 资源检查参数
        this.memoryLimitMB = 500;
        this.lastMemoryCheck = null;

        // 状态跟踪
        this.consecutiveFailures = 0;
        this.lastHeartbeat = null;
        this.healthHistory = []; // 最近100次健康检查记录
        this.maxHistorySize = 100;

        // 已通知过、但尚未成功发出恢复通知的问题分类（category -> 最近一次问题描述）。
        // 问题恢复后类别会保留在此，直到恢复通知真正发出才移除；窗口内被去抖时也保留，
        // 由后续健康心跳在窗口结束后补发（绝不丢弃）。
        this.activeIssueCategories = new Map();
        // 恢复通知去抖状态（category -> 上一次发送恢复通知的时间戳）
        this.lastRecoveryNotifyAt = new Map();
        this.recoveryNotifyDebounceMs = DEFAULT_RECOVERY_NOTIFY_DEBOUNCE;
        // 通知未送达日志节流（日志键 -> 上次写未送达 warn 的时间戳）：
        // 故障通知按问题实例去重键，恢复通知按 `recovery:<类别>`
        this.failureNotifyLogThrottle = new Map();
        // 刚发出 recovery_failed 的恢复周期内为 true，抑制紧接着补发 recovery_success
        this.suppressRecoveryNotifyInCycle = false;

        // 模拟故障状态（用于测试）
        this.simulatedFailures = new Set();
    }

    /**
     * 启动心跳监控
     */
    async start() {
        if (this.isRunning) {
            this.logger.warn('HeartbeatMonitor: 心跳监控已在运行中');
            return;
        }

        try {
            this.logger.info('HeartbeatMonitor: 启动心跳监控系统', {
                interval: this.interval,
                failureThreshold: this.failureThreshold
            });

            this.isRunning = true;
            this.consecutiveFailures = 0;

            // 立即执行一次心跳检查
            await this.performHeartbeat();

            // 首次检查期间若已被停止，则不再安排后续检查
            if (!this.isRunning) {
                return;
            }

            // 上一次检查完成后再安排下一次，避免慢检查重叠执行
            this.scheduleNextHeartbeat();

            this.logger.info('HeartbeatMonitor: 心跳监控启动成功');

        } catch (error) {
            this.logger.error('HeartbeatMonitor: 启动心跳监控失败', error.message);
            await this.stop();
        }
    }

    /**
     * 停止心跳监控
     */
    async stop() {
        const wasRunning = this.isRunning;
        if (this.intervalId !== null && this.intervalId !== undefined) {
            clearTimeout(this.intervalId);
            this.intervalId = null;
        }
        this.isRunning = false;

        if (wasRunning) {
            this.logger.info('HeartbeatMonitor: 停止心跳监控系统');
            this.logger.info('HeartbeatMonitor: 心跳监控已停止');
        }
    }

    /**
     * 在当前检查完成后安排下一次自动心跳
     */
    scheduleNextHeartbeat() {
        if (!this.isRunning) {
            return;
        }

        if (this.intervalId) {
            clearTimeout(this.intervalId);
        }

        this.intervalId = setTimeout(async () => {
            this.intervalId = null;
            try {
                await this.performHeartbeat();
            } catch (error) {
                this.logger.error('HeartbeatMonitor: 心跳检查执行失败', error.message);
            } finally {
                if (this.isRunning) {
                    this.scheduleNextHeartbeat();
                }
            }
        }, this.interval);
    }

    /**
     * 获取健康检查锁。自动检查不等待，手动检查会排队等待。
     */
    acquireCheckLock(waitForTurn = false) {
        if (!this.isChecking) {
            this.isChecking = true;
            return waitForTurn ? Promise.resolve(true) : true;
        }

        if (!waitForTurn) {
            return false;
        }

        return new Promise(resolve => {
            this.checkWaiters.push(resolve);
        });
    }

    /**
     * 释放健康检查锁，并把锁交给排队中的手动检查。
     */
    releaseCheckLock() {
        const nextWaiter = this.checkWaiters.shift();
        if (nextWaiter) {
            nextWaiter(true);
            return;
        }

        this.isChecking = false;
    }

    /**
     * 执行心跳检查
     */
    async performHeartbeat() {
        if (!this.acquireCheckLock()) {
            this.logger.warn('HeartbeatMonitor: 上一次心跳检查尚未完成，跳过本次检查');
            return false;
        }

        const startTime = Date.now();

        try {
            this.logger.debug('HeartbeatMonitor: 开始心跳检查');

            // 执行系统健康检查
            const healthCheck = await this.checkSystemHealth();

            // 检查期间监控被停止，丢弃本次结果，不再告警、恢复或续排
            if (!this.isRunning) {
                return false;
            }

            // 记录检查结果
            this.recordHealthCheck(healthCheck);

            // 根据结果采取行动
            if (healthCheck.healthy) {
                await this.onHealthyHeartbeat(healthCheck);
            } else {
                await this.onUnhealthyHeartbeat(healthCheck);
            }

            // 更新最后心跳时间
            this.lastHeartbeat = Date.now();

            const duration = Date.now() - startTime;
            this.logger.debug(`HeartbeatMonitor: 心跳检查完成，耗时${duration}ms`);

        } catch (error) {
            await this.onHeartbeatError(error);
        } finally {
            this.releaseCheckLock();
        }

        return true;
    }

    /**
     * 检查系统健康状态
     * @returns {Promise<Object>} 健康检查结果
     */
    async checkSystemHealth() {
        const healthCheck = {
            timestamp: new Date().toISOString(),
            healthy: true,
            issues: [],
            details: {}
        };

        try {
            // 1. 检查调度器健康状态
            healthCheck.details.scheduler = await this.checkSchedulerHealth();
            if (!healthCheck.details.scheduler.healthy) {
                healthCheck.healthy = false;
                healthCheck.issues.push(...healthCheck.details.scheduler.issues);
            }

            // 2. 检查任务健康状态
            healthCheck.details.tasks = await this.checkTasksHealth();
            if (!healthCheck.details.tasks.healthy) {
                healthCheck.healthy = false;
                healthCheck.issues.push(...healthCheck.details.tasks.issues);
            }

            // 3. 检查系统资源
            healthCheck.details.resources = await this.checkSystemResources();
            if (!healthCheck.details.resources.healthy) {
                healthCheck.healthy = false;
                healthCheck.issues.push(...healthCheck.details.resources.issues);
            }

            // 4. 检查环境依赖
            healthCheck.details.environment = await this.checkEnvironmentHealth();
            if (!healthCheck.details.environment.healthy) {
                healthCheck.healthy = false;
                healthCheck.issues.push(...healthCheck.details.environment.issues);
            }

        } catch (error) {
            healthCheck.healthy = false;
            healthCheck.issues.push(`健康检查执行失败: ${error.message}`);
            await this.logger.error('HeartbeatMonitor', '健康检查执行失败', { error: error.message });
        }

        return healthCheck;
    }

    /**
     * 检查调度器健康状态
     * @returns {Promise<Object>} 调度器健康状态
     */
    async checkSchedulerHealth() {
        try {
            // 模拟故障检查
            if (this.simulatedFailures.has('scheduler')) {
                return {
                    healthy: false,
                    issues: ['模拟调度器故障'],
                    isRunning: false,
                    totalTasks: 0,
                    activeTasks: 0,
                    scheduledTasks: 0
                };
            }

            const status = await this.taskScheduler.getStatus();
            const healthy = status.isRunning;

            return {
                healthy: healthy,
                issues: healthy ? [] : ['调度器未运行'],
                isRunning: status.isRunning,
                totalTasks: status.totalTasks || 0,
                activeTasks: status.activeTasks || 0,
                scheduledTasks: status.scheduledTasks || 0
            };

        } catch (error) {
            return {
                healthy: false,
                issues: [`调度器状态检查失败: ${error.message}`],
                isRunning: false,
                totalTasks: 0,
                activeTasks: 0,
                scheduledTasks: 0
            };
        }
    }

    /**
     * 检查任务健康状态
     * @returns {Promise<Object>} 任务健康状态
     */
    async checkTasksHealth() {
        try {
            // 模拟故障检查
            if (this.simulatedFailures.has('script-missing')) {
                return {
                    healthy: false,
                    issues: ['任务 模拟任务: 脚本文件不存在 C:/mock/missing.py'],
                    totalTasks: 1,
                    enabledTasks: 1,
                    healthyTasks: 0
                };
            }

            const tasks = await this.taskScheduler.getAllTasks();
            const enabledTasks = tasks.filter(task => task.enabled);
            const issues = [];
            let healthyTaskCount = 0;

            // 分批异步检查，避免大量慢路径同时占用系统资源
            for (let index = 0; index < enabledTasks.length; index += this.pathCheckConcurrency) {
                const taskBatch = enabledTasks.slice(index, index + this.pathCheckConcurrency);
                const batchResults = await Promise.all(taskBatch.map(task => this.checkTaskHealth(task)));

                for (const result of batchResults) {
                    if (result.healthy) {
                        healthyTaskCount++;
                    } else {
                        issues.push(result.issue);
                    }
                }
            }

            return {
                healthy: issues.length === 0,
                issues: issues,
                totalTasks: tasks.length,
                enabledTasks: enabledTasks.length,
                healthyTasks: healthyTaskCount
            };

        } catch (error) {
            return {
                healthy: false,
                issues: [`任务状态检查失败: ${error.message}`],
                totalTasks: 0,
                enabledTasks: 0,
                healthyTasks: 0
            };
        }
    }

    /**
     * 检查单个任务关联的脚本文件
     */
    async checkTaskHealth(task) {
        try {
            const scriptData = await this.taskScheduler.getScriptData(task.scriptId);
            if (!scriptData) {
                return { healthy: false, issue: `任务 ${task.name}: 关联脚本不存在` };
            }

            const pathResult = await this.checkScriptPath(scriptData.path);
            if (pathResult.exists) {
                return { healthy: true };
            }

            if (pathResult.timedOut) {
                return { healthy: false, issue: `任务 ${task.name}: 脚本文件检查超时 ${scriptData.path}` };
            }

            if (pathResult.error?.code === 'ENOENT') {
                return { healthy: false, issue: `任务 ${task.name}: 脚本文件不存在 ${scriptData.path}` };
            }

            return {
                healthy: false,
                issue: `任务 ${task.name}: 脚本文件无法访问 ${scriptData.path} - ${pathResult.error?.message || '未知错误'}`
            };
        } catch (error) {
            return { healthy: false, issue: `任务 ${task.name}: 检查失败 - ${error.message}` };
        }
    }

    /**
     * 异步检查脚本路径，并限制单次等待时间
     */
    acquireFileAccessSlot(timeoutMs) {
        if (this.activeFileAccesses < this.pathCheckConcurrency) {
            this.activeFileAccesses += 1;
            return Promise.resolve(true);
        }

        return new Promise(resolve => {
            const waiter = {
                timerId: null,
                resolve: acquired => {
                    clearTimeout(waiter.timerId);
                    resolve(acquired);
                }
            };

            waiter.timerId = setTimeout(() => {
                const index = this.fileAccessWaiters.indexOf(waiter);
                if (index === -1) {
                    return;
                }

                this.fileAccessWaiters.splice(index, 1);
                waiter.resolve(false);
            }, timeoutMs);

            this.fileAccessWaiters.push(waiter);
        });
    }

    /**
     * 释放文件访问名额。只有底层访问结束后才能调用。
     */
    releaseFileAccessSlot() {
        this.activeFileAccesses = Math.max(0, this.activeFileAccesses - 1);

        while (
            this.fileAccessWaiters.length > 0 &&
            this.activeFileAccesses < this.pathCheckConcurrency
        ) {
            const waiter = this.fileAccessWaiters.shift();
            this.activeFileAccesses += 1;
            waiter.resolve(true);
        }
    }

    async checkScriptPath(scriptPath, timeoutMs = this.pathCheckTimeout) {
        const deadline = Date.now() + timeoutMs;
        const acquired = await this.acquireFileAccessSlot(timeoutMs);
        if (!acquired) {
            return { exists: false, timedOut: true, error: null };
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
            this.releaseFileAccessSlot();
            return { exists: false, timedOut: true, error: null };
        }

        const accessPromise = Promise.resolve()
            .then(() => this.fileAccess(scriptPath, fs.constants.F_OK))
            .then(() => ({ exists: true, timedOut: false, error: null }))
            .catch(error => ({ exists: false, timedOut: false, error }));

        // 超时只结束本次等待；底层访问完成后才释放名额，避免后台访问越积越多。
        accessPromise.then(
            () => this.releaseFileAccessSlot(),
            () => this.releaseFileAccessSlot()
        );

        let timeoutId;
        const timeoutPromise = new Promise((resolve) => {
            timeoutId = setTimeout(() => {
                resolve({ exists: false, timedOut: true, error: null });
            }, remainingMs);
        });

        try {
            return await Promise.race([accessPromise, timeoutPromise]);
        } finally {
            clearTimeout(timeoutId);
        }
    }

    /**
     * 检查系统资源
     * @returns {Promise<Object>} 系统资源状态
     */
    async checkSystemResources() {
        try {
            const memoryUsage = process.memoryUsage();
            const uptime = process.uptime();
            const issues = [];

            // 检查内存使用量
            const heapUsedMB = memoryUsage.heapUsed / (1024 * 1024);
            this.lastMemoryCheck = {
                heapUsedMB: Number(heapUsedMB.toFixed(2)),
                memoryLimitMB: this.memoryLimitMB
            };

            if (heapUsedMB > this.memoryLimitMB) {
                issues.push(`内存使用量过高: ${heapUsedMB.toFixed(2)}MB`);
            }

            return {
                healthy: issues.length === 0,
                issues: issues,
                memory: {
                    heapUsed: memoryUsage.heapUsed,
                    heapTotal: memoryUsage.heapTotal,
                    external: memoryUsage.external,
                    heapUsedMB: heapUsedMB.toFixed(2)
                },
                uptime: uptime,
                uptimeHours: (uptime / 3600).toFixed(2)
            };

        } catch (error) {
            return {
                healthy: false,
                issues: [`系统资源检查失败: ${error.message}`],
                memory: null,
                uptime: 0
            };
        }
    }

    /**
     * 检查环境健康状态
     * @returns {Promise<Object>} 环境健康状态
     */
    async checkEnvironmentHealth() {
        try {
            // 模拟故障检查
            if (this.simulatedFailures.has('python')) {
                return {
                    healthy: false,
                    issues: ['模拟Python环境异常'],
                    environments: {
                        python: { available: false, error: '模拟Python环境不可用' }
                    },
                    checkedCount: 1,
                    availableCount: 0
                };
            }

            // 获取当前管理的脚本路径
            const scripts = await this.taskScheduler.getAllScripts();
            const scriptPaths = scripts.map(script => script.path);

            // 检查环境
            const envResult = await this.environmentChecker.checkEnvironmentsForScripts(scriptPaths);

            return envResult;

        } catch (error) {
            return {
                healthy: false,
                issues: [`环境检查失败: ${error.message}`],
                environments: {},
                checkedCount: 0,
                availableCount: 0
            };
        }
    }

    /**
     * 处理健康的心跳
     * @param {Object} healthCheck - 健康检查结果
     */
    async onHealthyHeartbeat(healthCheck) {
        // 之前通知过的异常已恢复：补发恢复通知（按类别去抖，不会刷屏）
        await this.notifyRecoveredIssues();

        // 重置失败计数
        if (this.consecutiveFailures > 0) {
            await this.logger.info('HeartbeatMonitor', `系统恢复健康，重置失败计数 (之前: ${this.consecutiveFailures})`);
            this.consecutiveFailures = 0;
        }

        await this.logger.debug('HeartbeatMonitor', '心跳检查正常', {
            scheduler: healthCheck.details.scheduler?.isRunning,
            tasks: `${healthCheck.details.tasks?.healthyTasks}/${healthCheck.details.tasks?.enabledTasks}`,
            environments: healthCheck.details.environment?.availableCount
        });
    }

    /**
     * 对已恢复的类别补发恢复通知
     * @param {number} now - 当前时间戳（便于测试注入）
     * @param {Set<string>} stillBrokenCategories - 当前仍不健康的类别（这些类别不算恢复，保留活跃状态）
     */
    async notifyRecoveredIssues(now = Date.now(), stillBrokenCategories = new Set()) {
        if (this.activeIssueCategories.size === 0) {
            return;
        }

        if (this.suppressRecoveryNotifyInCycle) {
            // 本轮刚发出 recovery_failed（自动恢复失败），不紧接着补发“已恢复”，
            // 待后续独立心跳再次确认健康后补发，避免用户看到互相矛盾的两条通知
            await this.logger.info('HeartbeatMonitor', '本轮刚发出自动恢复失败通知，恢复通知延后到后续健康心跳确认', {
                categories: Array.from(this.activeIssueCategories.keys())
            });
            return;
        }

        const categories = Array.from(this.activeIssueCategories.keys());
        const recovered = [];
        const deferred = [];
        for (const category of categories) {
            // 该类别当前仍不健康：不算恢复，保留在活跃集合中（不影响其它已恢复类别）
            if (stillBrokenCategories.has(category)) {
                continue;
            }
            if (this.shouldSendRecoveryNotification(category, now)) {
                recovered.push(category);
            } else {
                deferred.push(category);
            }
        }
        this.pruneRecoveryNotifyState(now);

        if (recovered.length === 0) {
            if (deferred.length > 0) {
                // 仍在去抖窗口内：类别保留在 activeIssueCategories 中，窗口结束后由后续心跳补发
                await this.logger.info('HeartbeatMonitor', '异常已恢复，但仍在恢复通知去抖窗口内，已延后补发', {
                    categories: deferred
                });
            }
            return;
        }

        const labels = recovered.map(category => ISSUE_CATEGORY_LABELS[category] || category);
        if (!this.notificationManager.isEnabled()) {
            // 通知被禁用：保留活跃类别以便启用后补发，不逐轮刷日志
            await this.logger.debug('HeartbeatMonitor', '通知功能已禁用，暂缓发送恢复通知', {
                categories: labels
            });
            return;
        }

        try {
            const result = await this.sendNotificationResult('recovery_success', {
                categories: labels.join('、'),
                details: `以下异常已恢复：${labels.join('、')}，系统恢复正常`
            }, { dedupeKey: this.buildRecoveryDedupeKey(recovered) });

            if (result.ok) {
                for (const category of recovered) {
                    this.lastRecoveryNotifyAt.set(category, now);
                    this.activeIssueCategories.delete(category);
                    // 送达后清掉该类别的日志节流记录，下次再失败可立即记录
                    this.failureNotifyLogThrottle.delete(this.buildRecoveryLogThrottleKey(category));
                }
                // 已恢复通知已送达：清理对应故障通知的去重记录，让后续真实故障能再次提醒
                this.clearFailureNotificationDeduplication(recovered);
                await this.logger.info('HeartbeatMonitor', '系统恢复健康，已发出恢复通知', {
                    categories: labels
                });
            } else if (result.reason === 'delivery_failed') {
                // 真正投递失败：只节流“未送达”日志，恢复通知永不放弃、下一轮健康心跳继续补发
                await this.recordRecoveryNotifyFailure(recovered, '投递失败（托盘不可用或系统通知失败）');
            } else {
                // disabled / deduped / unknown_type：正常跳过或用户设置，不写 warn、不放弃
                await this.logger.debug('HeartbeatMonitor', `恢复通知未发送（${result.reason}），保留活跃类别待下一轮`, {
                    categories: labels
                });
            }
        } catch (error) {
            await this.recordRecoveryNotifyFailure(recovered, `发送异常: ${error.message}`);
        }
    }

    /**
     * 记录恢复通知投递失败：只做日志节流，绝不放弃。
     * 与故障通知侧同构 —— 恢复通知未送达时保留 activeIssueCategories，
     * 托盘恢复后下一轮健康心跳立即补发；同一类别 10 分钟内最多写一条 warn
     * @param {string[]} categories - 发送失败的类别
     * @param {string} reason - 失败原因（用于日志）
     */
    async recordRecoveryNotifyFailure(categories, reason) {
        for (const category of categories) {
            await this.logFailureNotifyDeliveryThrottled(
                this.buildRecoveryLogThrottleKey(category),
                category,
                Date.now(),
                { kind: 'recovery', reason }
            );
        }
    }

    /**
     * 恢复通知未送达日志的节流键（与故障通知的实例键共用同一张节流表、互不干扰）
     * @param {string} category - 问题类别
     * @returns {string} 节流键
     */
    buildRecoveryLogThrottleKey(category) {
        return `recovery:${category}`;
    }

    /**
     * 恢复通知送达后清理对应类别的故障通知去重记录
     * @param {string[]} categories - 已恢复的类别
     */
    clearFailureNotificationDeduplication(categories) {
        if (typeof this.notificationManager.clearDeduplication !== 'function') {
            return;
        }
        const types = new Set();
        const prefixes = new Set();
        for (const category of categories) {
            for (const type of ISSUE_CATEGORY_FAILURE_TYPES[category] || []) {
                types.add(type);
                prefixes.add(this.buildFailureDedupeKeyPrefix(type, category));
            }
        }
        if (types.size > 0) {
            this.notificationManager.clearDeduplication(Array.from(types), Array.from(prefixes));
        }
    }

    /**
     * 故障通知去重键前缀：按「类型 + 类别」分组，前缀后再接问题实例标识
     * @param {string} type - 通知类型
     * @param {string} category - 问题类别
     * @returns {string} 去重键前缀
     */
    buildFailureDedupeKeyPrefix(type, category) {
        return `failure:${type}:${category}:`;
    }

    /**
     * 构造故障通知去重键：只使用稳定字段，优先级：
     * data.taskName → data.environment → category（同类别共用一把键）。
     * 绝不回退到 issue/details 原文（如内存读数每轮变化会造成键不稳定、每轮都通知）
     * @param {{type: string, category: string, data: Object}} notification - 分类结果
     * @returns {string} 去重键
     */
    buildFailureDedupeKey(notification) {
        const data = notification.data || {};
        let instance = data.taskName || data.environment;
        if (instance === undefined || instance === null || instance === '') {
            instance = notification.category;
        }
        return `${this.buildFailureDedupeKeyPrefix(notification.type, notification.category)}${instance}`;
    }

    /**
     * 统一发送入口：返回结构化结果，兼容只返回 boolean 的测试桩/旧实现
     * @param {string} type - 通知类型
     * @param {Object} data - 通知数据
     * @param {Object} options - 通知选项
     * @returns {Promise<{ok: boolean, reason: string}>}
     */
    async sendNotificationResult(type, data = {}, options = {}) {
        const raw = await this.notificationManager.sendNotification(type, data, {
            ...options,
            returnResult: true
        });
        return this.normalizeNotificationResult(raw);
    }

    /**
     * 兼容 boolean 桩与结构化结果，区分 disabled / deduped / delivery_failed
     * @param {*} raw - sendNotification 返回值
     * @returns {{ok: boolean, reason: string}}
     */
    normalizeNotificationResult(raw) {
        if (raw && typeof raw === 'object' && typeof raw.ok === 'boolean') {
            return { ok: raw.ok, reason: raw.reason || (raw.ok ? 'sent' : 'delivery_failed') };
        }
        if (raw === false) {
            // 旧桩/旧实现只回 boolean：false 只能视为投递失败
            return { ok: false, reason: 'delivery_failed' };
        }
        // 既有测试桩常返回 true/undefined，视为送达成功
        return { ok: true, reason: 'sent' };
    }

    /**
     * 通知未送达日志节流：同一日志键 NOTIFY_LOG_THROTTLE_MS 内最多写一条 warn。
     * 故障通知与恢复通知共用本表（键前缀不同，互不干扰）。
     * 只节流日志，不影响发送尝试；顺带清理过期节流记录避免状态无限增长
     * @param {string} instanceKey - 日志键（故障通知为问题实例去重键，恢复通知为 recovery:<类别>）
     * @param {string} category - 问题类别
     * @param {number} now - 当前时间戳
     * @param {{kind?: string, reason?: string}} meta - 日志补充信息（kind=recovery 时为恢复通知）
     * @returns {Promise<boolean>} 本次是否实际写入了日志
     */
    async logFailureNotifyDeliveryThrottled(instanceKey, category, now = Date.now(), meta = {}) {
        for (const [key, ts] of this.failureNotifyLogThrottle) {
            if (now - ts >= NOTIFY_LOG_THROTTLE_MS) {
                this.failureNotifyLogThrottle.delete(key);
            }
        }
        const lastWarnAt = this.failureNotifyLogThrottle.get(instanceKey);
        if (lastWarnAt !== undefined && now - lastWarnAt < NOTIFY_LOG_THROTTLE_MS) {
            return false;
        }
        this.failureNotifyLogThrottle.set(instanceKey, now);
        const message = meta.kind === 'recovery'
            ? '恢复通知未送达，将在下一轮健康心跳继续补发（永不放弃，日志已节流）'
            : '故障通知未送达，将在下一轮心跳继续重试（日志已节流）';
        await this.logger.warn('HeartbeatMonitor', message, {
            category: ISSUE_CATEGORY_LABELS[category] || category,
            instance: instanceKey,
            reason: meta.reason,
            throttleMs: NOTIFY_LOG_THROTTLE_MS
        });
        return true;
    }

    /**
     * 判断某个类别的恢复通知是否已越过去抖窗口
     * 只读判断，不修改状态；发送成功后再由调用方记录时间戳
     * @param {string} category - 问题分类
     * @param {number} now - 当前时间戳
     * @returns {boolean} 是否允许发送
     */
    shouldSendRecoveryNotification(category, now = Date.now()) {
        const lastAt = this.lastRecoveryNotifyAt.get(category);
        return !(lastAt !== undefined && now - lastAt < this.recoveryNotifyDebounceMs);
    }

    /**
     * 构造按类别区分的恢复通知去重键，避免不同类型异常共用全局 recovery_success 键
     * @param {string[]} categories - 问题分类列表
     * @returns {string} 去重键
     */
    buildRecoveryDedupeKey(categories) {
        const labels = categories
            .map(category => ISSUE_CATEGORY_LABELS[category] || category)
            .sort();
        return `recovery_success:${labels.join(',')}`;
    }

    /**
     * 清理已过期的恢复通知去抖状态，避免状态无限增长
     * @param {number} now - 当前时间戳
     */
    pruneRecoveryNotifyState(now = Date.now()) {
        for (const [category, lastAt] of this.lastRecoveryNotifyAt) {
            if (now - lastAt >= this.recoveryNotifyDebounceMs) {
                this.lastRecoveryNotifyAt.delete(category);
            }
        }
    }

    /**
     * 处理不健康的心跳
     * @param {Object} healthCheck - 健康检查结果
     */
    async onUnhealthyHeartbeat(healthCheck) {
        this.consecutiveFailures++;

        await this.logger.warn('HeartbeatMonitor', `心跳检查异常 (${this.consecutiveFailures}/${this.failureThreshold})`, {
            issues: healthCheck.issues
        });

        // 按类别独立推进恢复判断：即使整体不健康，已恢复的类别也能正常排队/补发恢复通知，
        // 不会被其它长期未恢复的类别饿死
        const currentCategories = this.getCurrentIssueCategories(healthCheck);
        await this.notifyRecoveredIssues(Date.now(), currentCategories);

        // 检查是否达到失败阈值
        if (this.consecutiveFailures >= this.failureThreshold) {
            await this.handleFailureThresholdReached(healthCheck);
        }
    }

    /**
     * 根据健康检查结果推导当前“仍不健康或无法判定”的问题类别
     * 只跳过无法判定的那个类别：缺失详情的子系统、以及出现无法归类的 heartbeat_failure issue，
     * 只影响各自对应的类别，其它能判定的类别照常推进恢复通知（不因单个判不准而全局跳过）。
     * 保守性保留：判不准的类别按“仍不健康”处理（宁可延后，不误报已恢复）。
     * @param {Object} healthCheck - 健康检查结果
     * @returns {Set<string>} 当前仍不健康或无法判定的类别集合
     */
    getCurrentIssueCategories(healthCheck) {
        const details = healthCheck?.details || {};
        const parts = {
            scheduler: details.scheduler,
            script_missing: details.tasks,
            system_resources: details.resources,
            environment_failure: details.environment
        };

        const stillBroken = new Set();
        for (const [category, part] of Object.entries(parts)) {
            // 该子系统结果缺失/无效：无法判定它是否已恢复，只把这一个类别按“仍不健康”处理
            if (!part || typeof part.healthy !== 'boolean' || !part.healthy) {
                stillBroken.add(category);
            }
        }

        const issues = Array.isArray(healthCheck?.issues) ? healthCheck.issues : [];
        for (const issue of issues) {
            const classified = this.classifyIssueNotification(issue);
            if (classified.category !== 'heartbeat_failure') {
                stillBroken.add(classified.category);
                continue;
            }
            if (/^(?:健康检查执行失败|手动检查失败)/.test(String(issue))) {
                // 健康检查整体失败：四个子系统状态都不可信，本轮全部按未恢复处理
                stillBroken.add('scheduler');
                stillBroken.add('script_missing');
                stillBroken.add('system_resources');
                stillBroken.add('environment_failure');
            }
            // 无法归类的问题只影响 heartbeat_failure 这一个类别，不阻塞其它类别
            stillBroken.add('heartbeat_failure');
        }

        return stillBroken;
    }

    /**
     * 处理达到失败阈值的情况
     * @param {Object} healthCheck - 健康检查结果
     */
    async handleFailureThresholdReached(healthCheck) {
        // 只在第一次达到阈值时执行恢复操作
        if (this.consecutiveFailures === this.failureThreshold) {
            await this.logger.error('HeartbeatMonitor', `连续失败次数达到阈值 (${this.consecutiveFailures}/${this.failureThreshold})，开始恢复操作`);

            // 发送通知
            await this.sendFailureNotifications(healthCheck);

            // 尝试恢复
            await this.attemptRecovery(healthCheck);
        } else {
            // 已经处理过阈值，只记录继续失败
            await this.logger.warn('HeartbeatMonitor', `心跳检查持续异常 (${this.consecutiveFailures}/${this.failureThreshold})`);
        }
    }

    /**
     * 发送故障通知
     * @param {Object} healthCheck - 健康检查结果
     */
    async sendFailureNotifications(healthCheck) {
        try {
            // 根据问题类型发送不同的通知
            for (const issue of healthCheck.issues) {
                const notification = this.classifyIssueNotification(issue);
                // 记录仍在持续且已告知用户的问题类别，恢复后据此补发恢复通知
                this.activeIssueCategories.set(notification.category, issue);

                const instanceKey = this.buildFailureDedupeKey(notification);

                let result;
                try {
                    result = await this.sendNotificationResult(notification.type, notification.data, {
                        dedupeKey: instanceKey
                    });
                } catch (error) {
                    await this.logger.error('HeartbeatMonitor', '发送故障通知失败', { error: error.message });
                    result = { ok: false, reason: 'delivery_failed' };
                }

                if (result.ok) {
                    // 送达后清掉该实例的日志节流记录，下次再出故障可立即记录
                    this.failureNotifyLogThrottle.delete(instanceKey);
                } else if (result.reason === 'delivery_failed') {
                    // 真正投递失败：只节流“未送达”日志，通知本身下一轮照常重试、永不放弃
                    await this.logFailureNotifyDeliveryThrottled(instanceKey, notification.category);
                } else {
                    // disabled / deduped / unknown_type：正常跳过或用户设置，不写 warn
                    await this.logger.debug('HeartbeatMonitor', `故障通知未发送（${result.reason}），不计入投递失败`, {
                        type: notification.type,
                        category: ISSUE_CATEGORY_LABELS[notification.category] || notification.category
                    });
                }
            }
        } catch (error) {
            await this.logger.error('HeartbeatMonitor', '发送故障通知失败', { error: error.message });
        }
    }

    /**
     * 按问题内容归类，返回对应的通知类型和模板数据
     * 采用结构化判定：只解析冒号前的类别标签/任务名和冒号后的描述前缀，
     * 不对整条 issue 文本做裸子串匹配，避免脚本路径里的字样（如“调度器”）污染分类。
     * @param {string} issue - 健康检查问题描述
     * @returns {{type: string, category: string, data: Object}} 通知类型、归类与数据
     */
    classifyIssueNotification(issue) {
        const text = typeof issue === 'string' ? issue : String(issue ?? '');
        const sepIndex = text.search(/[:：]/);
        const head = (sepIndex === -1 ? text : text.slice(0, sepIndex)).trim();

        // 任务与脚本：固定格式 "任务 <任务名>: <描述>" 或 "任务状态检查失败: <原因>"。
        // 只在冒号后的描述上做前缀匹配并提取路径，路径里的任何字样都不参与分类。
        if (head === '任务状态检查失败') {
            return { type: 'task_check_failed', category: 'script_missing', data: { details: text } };
        }
        // 任务名本身可能包含 ": " / "："（如 "FTP备份: 每日"），也可能包含描述前缀关键词
        // （如 "脚本文件不存在检测"、"检查失败统计"），因此必须用贪婪 (.+) 从最后一个能把
        // 已知描述前缀对上的分隔符处拆开，不能用非贪婪提前截断任务名；
        // 路径/描述里的任意字样都不会影响拆分与分类
        const taskMatch = text.match(
            /^任务 (.+)[:：] ?((?:关联脚本不存在|脚本文件不存在|脚本文件检查超时|脚本文件无法访问|检查失败).*)$/s
        );
        if (taskMatch) {
            const taskName = taskMatch[1];
            const detail = taskMatch[2];
            if (detail.startsWith('关联脚本不存在')) {
                return { type: 'task_script_unlinked', category: 'script_missing', data: { taskName } };
            }
            if (detail.startsWith('脚本文件不存在 ')) {
                const scriptPath = detail.slice('脚本文件不存在 '.length).trim();
                return {
                    type: 'script_missing',
                    category: 'script_missing',
                    data: { taskName, scriptPath: scriptPath || '未知路径' }
                };
            }
            if (detail === '脚本文件不存在') {
                return {
                    type: 'script_missing',
                    category: 'script_missing',
                    data: { taskName, scriptPath: '未知路径' }
                };
            }
            if (detail.startsWith('脚本文件检查超时 ')) {
                const scriptPath = detail.slice('脚本文件检查超时 '.length).trim();
                return {
                    type: 'script_check_timeout',
                    category: 'script_missing',
                    data: { taskName, scriptPath: scriptPath || '未知路径' }
                };
            }
            if (detail.startsWith('脚本文件无法访问 ')) {
                const rest = detail.slice('脚本文件无法访问 '.length);
                const pathMatch = rest.match(/^(.+?)(?: - |$)/);
                return {
                    type: 'script_unreachable',
                    category: 'script_missing',
                    data: { taskName, scriptPath: pathMatch ? pathMatch[1] : '未知路径' }
                };
            }
            if (detail.includes('检查失败')) {
                return { type: 'task_check_failed', category: 'script_missing', data: { details: text } };
            }
        }
        // 任务格式但描述分支全部落空（描述不是已知前缀）：兜底为任务检查失败，
        // 绝不掉进 heartbeat_failure（否则会污染 getCurrentIssueCategories 影响恢复判断）
        if (/^任务\s/.test(text)) {
            return { type: 'task_check_failed', category: 'script_missing', data: { details: text } };
        }

        // 调度器：只匹配冒号之前的类别前缀，不扫描任务描述或路径
        if (head.startsWith('调度器状态检查失败')) {
            return { type: 'scheduler_check_failed', category: 'scheduler', data: { details: text } };
        }
        if (head.startsWith('调度器') || head.startsWith('模拟调度器')) {
            return { type: 'scheduler_failure', category: 'scheduler', data: { details: text } };
        }

        // 系统资源
        if (head.startsWith('内存使用量过高')) {
            const usage = sepIndex === -1 ? '' : text.slice(sepIndex + 1).trim();
            return {
                type: 'resource_memory_high',
                category: 'system_resources',
                data: { details: usage || text }
            };
        }
        if (head.startsWith('系统资源检查失败')) {
            return { type: 'resource_check_failed', category: 'system_resources', data: { details: text } };
        }

        // 环境依赖
        if (head.startsWith('环境检查失败')) {
            return { type: 'environment_check_failed', category: 'environment_failure', data: { details: text } };
        }
        // 仅匹配真实环境检测格式（如 "Python环境: ..."）与模拟故障（如 "模拟Python环境异常"），
        // 且只看冒号前的标签段，避免把 "健康检查执行失败: 服务不可用" 等误判为环境问题
        const envHeadMatch = head.match(/^([A-Za-z0-9._+-]+)环境$/);
        const simulatedEnvMatch = envHeadMatch ? null : head.match(/^模拟([A-Za-z0-9._+-]+)环境(?:异常|不可用)/);
        const envMatch = envHeadMatch || simulatedEnvMatch;
        if (envMatch) {
            return {
                type: 'environment_failure',
                category: 'environment_failure',
                data: { environment: envMatch[1].trim() }
            };
        }

        // 兜底
        return {
            type: 'heartbeat_failure',
            category: 'heartbeat_failure',
            data: { count: this.consecutiveFailures, details: text }
        };
    }

    /**
     * 判断心跳是否被用户显式禁用（以调度器记录的明确意图为准）
     * @returns {boolean}
     */
    isHeartbeatDisabledByUser() {
        return this.taskScheduler?.heartbeatDisabledByUser === true;
    }

    /**
     * recovery_failed 发出后继续拉起监控；期间抑制立刻补发 recovery_success，
     * 避免“自动恢复失败”后紧接着“已恢复”的自相矛盾序列（后续健康心跳仍会补发恢复通知）
     * @param {Function} ensureMonitoringContinues - 拉起/续排监控的回调
     */
    async continueMonitoringAfterRecoveryFailed(ensureMonitoringContinues) {
        this.suppressRecoveryNotifyInCycle = true;
        try {
            await ensureMonitoringContinues();
        } finally {
            this.suppressRecoveryNotifyInCycle = false;
        }
    }

    /**
     * 尝试系统恢复
     * @param {Object} healthCheck - 健康检查结果
     */
    async attemptRecovery(healthCheck) {
        const ensureMonitoringContinues = async () => {
            // 用户显式禁用时既不自行拉起，也不改动调度器的启用标志
            if (this.isHeartbeatDisabledByUser()) {
                return;
            }
            if (!this.isRunning) {
                await this.start();
            } else if (!this.intervalId) {
                this.scheduleNextHeartbeat();
            }
            // 自行拉起/续排后同步调度器标志，避免 isRunning=true 与 heartbeatEnabled=false 不一致
            if (typeof this.taskScheduler?.setHeartbeatEnabled === 'function') {
                this.taskScheduler.setHeartbeatEnabled(this.isRunning);
            }
        };

        try {
            const hasSchedulerIssues = !healthCheck.details.scheduler?.healthy;
            const hasTaskIssues = !healthCheck.details.tasks?.healthy;
            const hasEnvironmentIssues = !healthCheck.details.environment?.healthy;
            const hasResourceIssues = !healthCheck.details.resources?.healthy;

            if (hasSchedulerIssues) {
                await this.logger.info('HeartbeatMonitor', '检测到调度器异常，尝试重启调度器');
                await this.logger.info('HeartbeatMonitor', '根据配置，仅对调度器故障执行自动恢复，其他问题需要手动处理');

                // restart() 会校验重启后的调度器状态，只有成功才发送恢复通知
                const recoveryResult = await this.taskScheduler.restart();

                if (recoveryResult?.success) {
                    // 兜底确认心跳监控确实存活，避免把初始化失败当成恢复成功
                    if (this.isRunning && this.intervalId) {
                        await this.logger.info('HeartbeatMonitor', '调度器重启成功，系统已恢复', {
                            message: recoveryResult.message
                        });
                        // 同一类别的恢复通知同样受去抖窗口保护
                        if (!this.shouldSendRecoveryNotification('scheduler')) {
                            // 仍在去抖窗口内：不立即发送，类别保留在活跃集合中，由后续健康心跳在窗口结束后补发
                            await this.logger.info('HeartbeatMonitor', '调度器恢复通知仍在去抖窗口内，已延后补发');
                        } else if (!this.notificationManager.isEnabled()) {
                            // 通知被禁用：保留活跃类别，启用后由下一轮健康心跳补发
                            await this.logger.debug('HeartbeatMonitor', '通知功能已禁用，暂缓发送调度器恢复通知');
                        } else {
                            try {
                                const result = await this.sendNotificationResult('recovery_success', {
                                    categories: ISSUE_CATEGORY_LABELS.scheduler,
                                    details: `${recoveryResult.message || '调度器重启成功'}，系统恢复正常`
                                }, { dedupeKey: this.buildRecoveryDedupeKey(['scheduler']) });

                                if (result.ok) {
                                    this.lastRecoveryNotifyAt.set('scheduler', Date.now());
                                    this.activeIssueCategories.delete('scheduler');
                                    this.failureNotifyLogThrottle.delete(this.buildRecoveryLogThrottleKey('scheduler'));
                                    this.clearFailureNotificationDeduplication(['scheduler']);
                                    await this.logger.info('HeartbeatMonitor', '调度器恢复成功，已发出恢复通知', {
                                        categories: ISSUE_CATEGORY_LABELS.scheduler
                                    });
                                } else if (result.reason === 'delivery_failed') {
                                    // 投递失败：只节流日志，恢复通知永不放弃、由后续健康心跳补发
                                    await this.recordRecoveryNotifyFailure(['scheduler'], '投递失败（托盘不可用或系统通知失败）');
                                } else {
                                    await this.logger.debug('HeartbeatMonitor', `调度器恢复通知未发送（${result.reason}），保留活跃类别待下一轮`);
                                }
                            } catch (error) {
                                await this.recordRecoveryNotifyFailure(['scheduler'], `发送异常: ${error.message}`);
                            }
                        }
                    } else if (this.isHeartbeatDisabledByUser()) {
                        // 用户在恢复期间显式禁用了心跳：静默跳过，不误发 recovery_failed
                        await this.logger.info('HeartbeatMonitor', '心跳监控已被用户禁用，跳过恢复通知与续排');
                    } else {
                        const reason = '调度器重启成功但心跳监控未运行';
                        await this.logger.error('HeartbeatMonitor', '调度器重启成功但心跳监控未运行', { reason });
                        await this.notificationManager.sendNotification('recovery_failed', {
                            action: '重启调度器',
                            reason
                        });
                        await this.continueMonitoringAfterRecoveryFailed(ensureMonitoringContinues);
                    }
                } else {
                    const reason = recoveryResult?.message || '未知原因';
                    await this.logger.error('HeartbeatMonitor', '调度器重启失败，系统尚未恢复', { reason });
                    await this.notificationManager.sendNotification('recovery_failed', {
                        action: '重启调度器',
                        reason
                    });

                    // 重启失败可能已停止心跳监控，重新拉起以保证后续检查、重试和告警
                    await this.continueMonitoringAfterRecoveryFailed(ensureMonitoringContinues);
                }
            } else {
                // 分析具体问题类型，给出更详细的说明
                if (hasTaskIssues) {
                    await this.logger.warn('HeartbeatMonitor', '检测到任务相关问题（如脚本文件丢失），需要手动处理');
                }
                if (hasEnvironmentIssues) {
                    await this.logger.warn('HeartbeatMonitor', '检测到环境依赖问题，需要手动检查环境配置');
                }
                if (hasResourceIssues) {
                    await this.logger.warn('HeartbeatMonitor', '检测到系统资源问题，建议检查内存使用情况');
                }
                if (!hasTaskIssues && !hasEnvironmentIssues && !hasResourceIssues) {
                    await this.logger.warn('HeartbeatMonitor', '检测到未知问题，无可执行的自动恢复操作');
                }

                await this.logger.info('HeartbeatMonitor', '根据配置，仅对调度器故障执行自动恢复，其他问题需要手动处理');
            }

        } catch (error) {
            await this.logger.error('HeartbeatMonitor', '恢复操作失败', { error: error.message });
            await ensureMonitoringContinues();
        } finally {
            // 重置失败计数，避免无限累加；下一次达到阈值时会重新评估并重试恢复
            this.consecutiveFailures = 0;
            await this.logger.info('HeartbeatMonitor', '已重置失败计数，继续监控系统状态');
        }
    }

    /**
     * 处理心跳检查错误
     * @param {Error} error - 错误对象
     */
    async onHeartbeatError(error) {
        this.consecutiveFailures++;
        await this.logger.error('HeartbeatMonitor', '心跳检查发生错误', {
            error: error.message,
            consecutiveFailures: this.consecutiveFailures
        });
    }

    /**
     * 记录健康检查结果
     * @param {Object} healthCheck - 健康检查结果
     */
    recordHealthCheck(healthCheck) {
        this.healthHistory.unshift(healthCheck);

        // 限制历史记录大小
        if (this.healthHistory.length > this.maxHistorySize) {
            this.healthHistory = this.healthHistory.slice(0, this.maxHistorySize);
        }
    }

    /**
     * 获取心跳状态
     * @returns {Object} 心跳状态
     */
    getStatus() {
        return {
            isRunning: this.isRunning,
            interval: this.interval,
            failureThreshold: this.failureThreshold,
            consecutiveFailures: this.consecutiveFailures,
            lastHeartbeat: this.lastHeartbeat,
            healthHistoryCount: this.healthHistory.length,
            recentHealth: this.healthHistory.slice(0, 5)
        };
    }

    /**
     * 获取健康历史
     * @param {number} limit - 限制数量
     * @returns {Array} 健康历史
     */
    getHealthHistory(limit = 20) {
        return this.healthHistory.slice(0, limit);
    }

    /**
     * 手动触发心跳检查（不影响自动监控计数器）
     * @returns {Promise<Object>} 检查结果
     */
    async triggerManualCheck() {
        await this.logger.info('HeartbeatMonitor', '手动触发心跳检查');

        // 手动检查和自动检查共用同一把锁，避免同时读取和修改健康状态。
        await this.acquireCheckLock(true);

        try {
            // 执行独立的健康检查，不触发自动监控的失败处理流程。
            const healthCheck = await this.checkSystemHealth();

            // 记录检查结果到历史，但不触发自动监控逻辑
            this.recordHealthCheck(healthCheck);

            // 更新最后心跳时间
            this.lastHeartbeat = Date.now();

            await this.logger.info('HeartbeatMonitor', '手动心跳检查完成', {
                healthy: healthCheck.healthy,
                issues: healthCheck.issues.length,
                failureCount: this.consecutiveFailures
            });

            return healthCheck;

        } catch (error) {
            await this.logger.error('HeartbeatMonitor', '手动心跳检查失败', {
                error: error.message,
                failureCount: this.consecutiveFailures
            });

            // 返回错误状态的健康检查结果
            return {
                timestamp: new Date().toISOString(),
                healthy: false,
                issues: [`手动检查失败: ${error.message}`],
                details: {
                    scheduler: { healthy: false, issues: ['检查失败'] },
                    tasks: { healthy: false, issues: ['检查失败'] },
                    resources: { healthy: false, issues: ['检查失败'] },
                    environment: { healthy: false, issues: ['检查失败'] }
                }
            };
        } finally {
            this.releaseCheckLock();
        }
    }

    /**
     * 模拟故障（用于测试）
     * @param {string} type - 故障类型
     */
    simulateFailure(type) {
        this.simulatedFailures.add(type);
        this.logger.warn('HeartbeatMonitor', `模拟故障已启用: ${type}`);
    }

    /**
     * 重置模拟故障
     * @param {string} type - 故障类型，不指定则重置所有
     */
    resetSimulation(type = null) {
        if (type) {
            this.simulatedFailures.delete(type);
            this.logger.info('HeartbeatMonitor', `模拟故障已重置: ${type}`);
        } else {
            this.simulatedFailures.clear();
            this.logger.info('HeartbeatMonitor', '所有模拟故障已重置');
        }
    }

    /**
     * 设置托盘引用
     * @param {Tray} tray - 托盘对象
     */
    setTray(tray) {
        this.tray = tray;
        this.notificationManager.setTray(tray);
    }

    /**
     * 更新心跳监控配置
     * @param {Object} config - 配置对象
     * @returns {boolean} 更新是否成功
     */
    updateConfig(config) {
        try {
            let needRestart = false;

            // 更新监控间隔
            if (config.heartbeatInterval && config.heartbeatInterval !== this.interval) {
                const previousInterval = this.interval;
                this.interval = this.clampInterval(config.heartbeatInterval);
                needRestart = this.isRunning;
                this.logger.info('HeartbeatMonitor', `监控间隔已更新为 ${this.interval}ms`, {
                    requested: config.heartbeatInterval,
                    previous: previousInterval,
                    range: `${MIN_HEARTBEAT_INTERVAL}-${MAX_HEARTBEAT_INTERVAL}ms`
                });
            }

            // 更新失败阈值
            if (config.heartbeatFailureThreshold && config.heartbeatFailureThreshold !== this.failureThreshold) {
                this.failureThreshold = config.heartbeatFailureThreshold;
                this.logger.info('HeartbeatMonitor', `失败阈值已更新为 ${this.failureThreshold}次`);
            }

            // 更新通知设置
            if (typeof config.heartbeatNotifications === 'boolean') {
                this.notificationManager.setEnabled(config.heartbeatNotifications);
                this.logger.info('HeartbeatMonitor', `通知功能已${config.heartbeatNotifications ? '启用' : '禁用'}`);
            }

            // 心跳日志开关只控制心跳文件，不影响应用主日志
            if (typeof config.heartbeatLogging === 'boolean') {
                setHeartbeatLoggingEnabled(config.heartbeatLogging);
                this.logger.info('HeartbeatMonitor', `心跳日志已${config.heartbeatLogging ? '启用' : '禁用'}`);
            }

            // 监控间隔变化时重新安排下一次检查，不切换运行状态
            if (needRestart) {
                this.logger.info('HeartbeatMonitor', '监控间隔已更改，重新安排下一次检查');
                if (!this.isChecking) {
                    this.scheduleNextHeartbeat();
                }
            }

            return true;
        } catch (error) {
            this.logger.error('HeartbeatMonitor', '更新配置失败', error.message);
            return false;
        }
    }

    /**
     * 把心跳间隔钳制到允许范围（10秒~5分钟）
     * @param {number} value - 期望间隔
     * @returns {number} 钳制后的间隔
     */
    clampInterval(value) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed <= 0) {
            return DEFAULT_HEARTBEAT_INTERVAL;
        }

        return Math.min(MAX_HEARTBEAT_INTERVAL, Math.max(MIN_HEARTBEAT_INTERVAL, Math.round(parsed)));
    }
}

module.exports = HeartbeatMonitor;
