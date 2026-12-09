const EnvironmentChecker = require('./environment-checker');
const NotificationManager = require('./notification-manager');
const { heartbeatLog, setHeartbeatLoggingEnabled } = require('./logger-config');
const fs = require('fs');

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
        this.interval = 10000; // 10秒间隔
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

        // 状态跟踪
        this.consecutiveFailures = 0;
        this.lastHeartbeat = null;
        this.healthHistory = []; // 最近100次健康检查记录
        this.maxHistorySize = 100;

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

            // 上一次检查完成后再安排下一次，避免慢检查重叠执行
            this.scheduleNextHeartbeat();

            this.logger.info('HeartbeatMonitor: 心跳监控启动成功');

        } catch (error) {
            this.logger.error('HeartbeatMonitor: 启动心跳监控失败', error.message);
            this.isRunning = false;
        }
    }

    /**
     * 停止心跳监控
     */
    async stop() {
        if (!this.isRunning) {
            return;
        }

        this.logger.info('HeartbeatMonitor: 停止心跳监控系统');

        this.isRunning = false;
        if (this.intervalId) {
            clearTimeout(this.intervalId);
            this.intervalId = null;
        }

        this.logger.info('HeartbeatMonitor: 心跳监控已停止');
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
                    issues: ['模拟脚本文件丢失'],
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

            // 检查内存使用量（超过500MB警告）
            const heapUsedMB = memoryUsage.heapUsed / (1024 * 1024);
            if (heapUsedMB > 500) {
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
     * 处理不健康的心跳
     * @param {Object} healthCheck - 健康检查结果
     */
    async onUnhealthyHeartbeat(healthCheck) {
        this.consecutiveFailures++;

        await this.logger.warn('HeartbeatMonitor', `心跳检查异常 (${this.consecutiveFailures}/${this.failureThreshold})`, {
            issues: healthCheck.issues
        });

        // 检查是否达到失败阈值
        if (this.consecutiveFailures >= this.failureThreshold) {
            await this.handleFailureThresholdReached(healthCheck);
        }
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
                if (issue.includes('调度器')) {
                    await this.notificationManager.sendNotification('scheduler_failure');
                } else if (issue.includes('脚本文件')) {
                    await this.notificationManager.sendNotification('script_missing', {
                        scriptPath: issue.split(':')[1]?.trim() || '未知路径'
                    });
                } else if (issue.includes('环境')) {
                    const envMatch = issue.match(/(\w+)环境/);
                    const environment = envMatch ? envMatch[1] : '未知环境';
                    await this.notificationManager.sendNotification('environment_failure', {
                        environment: environment
                    });
                } else {
                    await this.notificationManager.sendNotification('heartbeat_failure', {
                        count: this.consecutiveFailures,
                        details: issue
                    });
                }
            }
        } catch (error) {
            await this.logger.error('HeartbeatMonitor', '发送故障通知失败', { error: error.message });
        }
    }

    /**
     * 尝试系统恢复
     * @param {Object} healthCheck - 健康检查结果
     */
    async attemptRecovery(healthCheck) {
        try {
            let recoveryAttempted = false;

            // 检查调度器问题
            if (!healthCheck.details.scheduler?.healthy) {
                await this.logger.info('HeartbeatMonitor', '检测到调度器异常，尝试重启调度器');
                await this.taskScheduler.restart();
                recoveryAttempted = true;

                // 发送恢复通知
                await this.notificationManager.sendNotification('recovery_success');
                await this.logger.info('HeartbeatMonitor', '调度器重启完成，系统已恢复');
            }

            // 检查其他类型的问题
            const hasTaskIssues = !healthCheck.details.tasks?.healthy;
            const hasEnvironmentIssues = !healthCheck.details.environment?.healthy;
            const hasResourceIssues = !healthCheck.details.resources?.healthy;

            if (recoveryAttempted) {
                await this.logger.info('HeartbeatMonitor', '自动恢复操作完成，重置失败计数');
                this.consecutiveFailures = 0;
            } else {
                // 分析具体问题类型，给出更详细的说明
                if (hasTaskIssues) {
                    await this.logger.warn('HeartbeatMonitor', '检测到任务相关问题（如脚本文件丢失），需要手动处理');
                } else if (hasEnvironmentIssues) {
                    await this.logger.warn('HeartbeatMonitor', '检测到环境依赖问题，需要手动检查环境配置');
                } else if (hasResourceIssues) {
                    await this.logger.warn('HeartbeatMonitor', '检测到系统资源问题，建议检查内存使用情况');
                } else {
                    await this.logger.warn('HeartbeatMonitor', '检测到未知问题，无可执行的自动恢复操作');
                }

                await this.logger.info('HeartbeatMonitor', '根据配置，仅对调度器故障执行自动恢复，其他问题需要手动处理');

                // 对于无法自动恢复的问题，在达到阈值后重置计数，避免无限累加
                // 这样可以确保通知只发送一次，但监控会继续
                this.consecutiveFailures = 0;
                await this.logger.info('HeartbeatMonitor', '已重置失败计数，继续监控系统状态');
            }

        } catch (error) {
            await this.logger.error('HeartbeatMonitor', '恢复操作失败', { error: error.message });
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
                this.interval = config.heartbeatInterval;
                needRestart = this.isRunning;
                this.logger.info('HeartbeatMonitor', `监控间隔已更新为 ${this.interval}ms`);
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
}

module.exports = HeartbeatMonitor;
