const log = require('electron-log/main');
const path = require('path');
const fs = require('fs');
const { app } = require('electron');
const os = require('os');

/**
 * 日志系统配置
 * 使用electron-log实现双日志系统：应用日志 + 心跳日志
 */
class LoggerConfig {
    constructor() {
        // 获取用户数据路径
        let userDataPath;
        try {
            userDataPath = app.getPath('userData');
        } catch (error) {
            userDataPath = path.join(os.homedir(), '.script-manager');
        }

        this.logDir = path.join(userDataPath, 'logs');
        this.retentionDays = 5; // 保留5天

        // 确保日志目录存在
        if (!fs.existsSync(this.logDir)) {
            fs.mkdirSync(this.logDir, { recursive: true });
        }

        this.setupLoggers();
    }

    /**
     * 设置日志记录器
     */
    setupLoggers() {
        // 1. 配置应用主日志
        this.appLog = log;
        this.setupAppLogger();

        // 2. 创建心跳专用日志
        this.heartbeatLog = log.create({ logId: 'heartbeat' });
        this.setupHeartbeatLogger();

        // 3. 启动定期清理
        this.startLogCleanup();

        this.appLog.info('LoggerConfig: 双日志系统初始化完成', {
            logDir: this.logDir,
            retentionDays: this.retentionDays
        });
    }

    /**
     * 配置应用主日志
     */
    setupAppLogger() {
        // 文件路径：app-YYYY-MM-DD.log
        this.appLog.transports.file.resolvePathFn = () => {
            const today = this.getBeijingDateString();
            return path.join(this.logDir, `app-${today}.log`);
        };

        // 日志格式（北京时间）
        this.appLog.transports.file.format = '[{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}] {text}';

        // 控制台格式
        this.appLog.transports.console.format = '[{h}:{i}:{s}.{ms}] [{level}] {text}';

        // 文件大小限制
        this.appLog.transports.file.maxSize = 10 * 1024 * 1024; // 10MB

        // 日志级别
        this.appLog.transports.file.level = 'info';
        this.appLog.transports.console.level = 'debug';

        // 使用北京时间
        this.setupBeijingTime(this.appLog);
    }

    /**
     * 配置心跳专用日志
     */
    setupHeartbeatLogger() {
        // 文件路径：heartbeat-YYYY-MM-DD.log
        this.heartbeatLog.transports.file.resolvePathFn = () => {
            const today = this.getBeijingDateString();
            return path.join(this.logDir, `heartbeat-${today}.log`);
        };

        // 日志格式（北京时间）
        this.heartbeatLog.transports.file.format = '[{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}] {text}';

        // 禁用心跳日志的控制台输出（减少干扰）
        this.heartbeatLog.transports.console.level = false;

        // 文件大小限制
        this.heartbeatLog.transports.file.maxSize = 10 * 1024 * 1024; // 10MB

        // 日志级别
        this.heartbeatLog.transports.file.level = 'info';

        // 使用北京时间
        this.setupBeijingTime(this.heartbeatLog);
    }

    /**
     * 启用或禁用心跳文件日志
     * @param {boolean} enabled - 是否写入心跳日志文件
     */
    setHeartbeatLoggingEnabled(enabled) {
        this.heartbeatLog.transports.file.level = enabled ? 'info' : false;
    }

    /**
     * 为日志器补齐缺失的默认级别与格式。
     * 级别和格式由 setupAppLogger / setupHeartbeatLogger 分别配置，这里只补默认值，
     * 不覆盖已有设置（避免把心跳日志的 console.level=false 改回 debug，或覆盖心跳日志格式）。
     */
    setupBeijingTime(logger) {
        if (!logger || !logger.transports) {
            return;
        }

        const fileTransport = logger.transports.file;
        if (fileTransport) {
            if (fileTransport.level === undefined) {
                fileTransport.level = 'info';
            }
            if (!fileTransport.format) {
                fileTransport.format = '[{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}] {text}';
            }
        }

        const consoleTransport = logger.transports.console;
        if (consoleTransport) {
            if (consoleTransport.level === undefined) {
                consoleTransport.level = 'debug';
            }
            if (!consoleTransport.format) {
                consoleTransport.format = '[{h}:{i}:{s}.{ms}] [{level}] {text}';
            }
        }
    }

    /**
     * 获取北京时间
     */
    getBeijingTime() {
        // 使用标准时区转换API获取北京时间，兼容任何系统时区
        const now = new Date();
        return new Date(now.toLocaleString("en-US", {timeZone: "Asia/Shanghai"}));
    }

    /**
     * 获取北京时间日期字符串 YYYY-MM-DD
     */
    getBeijingDateString() {
        const beijingTime = this.getBeijingTime();
        const year = beijingTime.getFullYear();
        const month = String(beijingTime.getMonth() + 1).padStart(2, '0');
        const day = String(beijingTime.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    /**
     * 格式化北京时间为完整时间戳
     */
    formatBeijingTime(beijingTime) {
        const year = beijingTime.getFullYear();
        const month = String(beijingTime.getMonth() + 1).padStart(2, '0');
        const day = String(beijingTime.getDate()).padStart(2, '0');
        const hour = String(beijingTime.getHours()).padStart(2, '0');
        const minute = String(beijingTime.getMinutes()).padStart(2, '0');
        const second = String(beijingTime.getSeconds()).padStart(2, '0');
        const ms = String(beijingTime.getMilliseconds()).padStart(3, '0');
        return `${year}-${month}-${day} ${hour}:${minute}:${second}.${ms}`;
    }

    /**
     * 格式化北京时间为短时间戳（控制台用）
     */
    formatBeijingTimeShort(beijingTime) {
        const hour = String(beijingTime.getHours()).padStart(2, '0');
        const minute = String(beijingTime.getMinutes()).padStart(2, '0');
        const second = String(beijingTime.getSeconds()).padStart(2, '0');
        const ms = String(beijingTime.getMilliseconds()).padStart(3, '0');
        return `${hour}:${minute}:${second}.${ms}`;
    }

    /**
     * 启动日志清理定时器
     */
    startLogCleanup() {
        // 立即执行一次清理
        this.cleanOldLogs();

        // 每天凌晨2点执行清理（北京时间）
        const cleanupInterval = 24 * 60 * 60 * 1000; // 24小时
        this.cleanupTimer = setInterval(() => {
            this.cleanOldLogs();
        }, cleanupInterval);

        // 后台清理不应阻止 Node.js 测试进程正常退出
        this.cleanupTimer.unref?.();
    }

    /**
     * 清理过期日志文件
     */
    async cleanOldLogs() {
        try {
            const files = await fs.promises.readdir(this.logDir);
            const cutoffDate = new Date();
            cutoffDate.setDate(cutoffDate.getDate() - this.retentionDays);

            let cleanedCount = 0;

            for (const file of files) {
                // 只清理我们的日志文件
                if (!(file.startsWith('app-') || file.startsWith('heartbeat-')) || !file.endsWith('.log')) {
                    continue;
                }

                const filePath = path.join(this.logDir, file);
                try {
                    const stats = await fs.promises.stat(filePath);

                    if (stats.mtime < cutoffDate) {
                        await fs.promises.unlink(filePath);
                        cleanedCount++;
                        this.appLog.info(`LoggerConfig: 已删除过期日志文件: ${file}`);
                    }
                } catch (error) {
                    this.appLog.warn(`LoggerConfig: 清理日志文件失败: ${file}`, error.message);
                }
            }

            if (cleanedCount > 0) {
                this.appLog.info(`LoggerConfig: 日志清理完成，删除了 ${cleanedCount} 个过期文件`);
            }

        } catch (error) {
            this.appLog.error('LoggerConfig: 清理过期日志失败', error.message);
        }
    }

    /**
     * 获取应用日志记录器
     */
    getAppLogger() {
        return this.appLog;
    }

    /**
     * 获取心跳日志记录器
     */
    getHeartbeatLogger() {
        return this.heartbeatLog;
    }

    /**
     * 获取日志统计信息
     */
    async getLogStats() {
        try {
            const files = await fs.promises.readdir(this.logDir);
            const logFiles = files.filter(file =>
                (file.startsWith('app-') || file.startsWith('heartbeat-')) && file.endsWith('.log')
            );

            let totalSize = 0;
            const fileDetails = [];

            for (const file of logFiles) {
                try {
                    const filePath = path.join(this.logDir, file);
                    const stats = await fs.promises.stat(filePath);
                    totalSize += stats.size;
                    fileDetails.push({
                        name: file,
                        size: stats.size,
                        modified: stats.mtime
                    });
                } catch (error) {
                    // 忽略单个文件错误
                }
            }

            return {
                fileCount: logFiles.length,
                totalSize: totalSize,
                totalSizeMB: (totalSize / (1024 * 1024)).toFixed(2),
                files: fileDetails.sort((a, b) => b.modified - a.modified),
                logDir: this.logDir,
                retentionDays: this.retentionDays
            };
        } catch (error) {
            this.appLog.error('LoggerConfig: 获取日志统计失败', error.message);
            return null;
        }
    }
}

// 创建全局日志配置实例
const loggerConfig = new LoggerConfig();

// 导出日志记录器
module.exports = {
    appLog: loggerConfig.getAppLogger(),
    heartbeatLog: loggerConfig.getHeartbeatLogger(),
    setHeartbeatLoggingEnabled: enabled => loggerConfig.setHeartbeatLoggingEnabled(enabled),
    getLogStats: () => loggerConfig.getLogStats()
};
