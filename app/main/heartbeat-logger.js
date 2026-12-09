const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const LoggerConfig = require('./logger-config');

// 尝试导入Electron，如果失败则使用模拟
let app;
try {
  app = require('electron').app;
} catch (error) {
  // 在测试环境中使用模拟
  app = {
    getPath: (name) => {
      if (name === 'userData') {
        return path.join(os.homedir(), '.script-manager-test');
      }
      return os.tmpdir();
    }
  };
}

/**
 * 心跳日志管理器 - 独立的心跳监控日志记录和管理系统
 */
class HeartbeatLogger {
    constructor() {
        // 安全地获取用户数据路径
        let userDataPath;
        try {
            userDataPath = app.getPath('userData');
        } catch (error) {
            // 如果app不可用，使用默认路径
            userDataPath = path.join(os.homedir(), '.script-manager');
        }

        this.logDir = path.join(userDataPath, 'logs');
        this.maxFileSize = 10 * 1024 * 1024; // 10MB
        this.retentionDays = 30; // 保留30天
        this.initialized = false;

        // 初始化LoggerConfig实例用于北京时间处理
        this.loggerConfig = new LoggerConfig();

        // 日志级别配置
        this.levels = {
            DEBUG: { priority: 0, color: '\x1b[36m' }, // 青色
            INFO: { priority: 1, color: '\x1b[32m' },  // 绿色
            WARN: { priority: 2, color: '\x1b[33m' },  // 黄色
            ERROR: { priority: 3, color: '\x1b[31m' }  // 红色
        };

        this.currentLevel = 'INFO'; // 默认日志级别
        this.resetColor = '\x1b[0m';
    }

    /**
     * 初始化日志系统
     */
    async initialize() {
        try {
            // 创建日志目录
            await fs.mkdir(this.logDir, { recursive: true });

            // 清理过期日志
            await this.cleanOldLogs();

            this.initialized = true;
            await this.info('HeartbeatLogger', '心跳日志系统初始化完成');

        } catch (error) {
            console.error('心跳日志系统初始化失败:', error);
            this.initialized = false;
        }
    }

    /**
     * 记录DEBUG级别日志
     * @param {string} component - 组件名称
     * @param {string} message - 日志消息
     * @param {Object} data - 附加数据
     */
    async debug(component, message, data = null) {
        await this.log('DEBUG', component, message, data);
    }

    /**
     * 记录INFO级别日志
     * @param {string} component - 组件名称
     * @param {string} message - 日志消息
     * @param {Object} data - 附加数据
     */
    async info(component, message, data = null) {
        await this.log('INFO', component, message, data);
    }

    /**
     * 记录WARN级别日志
     * @param {string} component - 组件名称
     * @param {string} message - 日志消息
     * @param {Object} data - 附加数据
     */
    async warn(component, message, data = null) {
        await this.log('WARN', component, message, data);
    }

    /**
     * 记录ERROR级别日志
     * @param {string} component - 组件名称
     * @param {string} message - 日志消息
     * @param {Object} data - 附加数据
     */
    async error(component, message, data = null) {
        await this.log('ERROR', component, message, data);
    }

    /**
     * 记录日志
     * @param {string} level - 日志级别
     * @param {string} component - 组件名称
     * @param {string} message - 日志消息
     * @param {Object} data - 附加数据
     */
    async log(level, component, message, data = null) {
        if (!this.initialized) {
            await this.initialize();
        }

        // 检查日志级别
        if (this.levels[level].priority < this.levels[this.currentLevel].priority) {
            return;
        }

        const timestamp = this.loggerConfig.formatBeijingTime(this.loggerConfig.getBeijingTime());
        const logEntry = {
            timestamp,
            level,
            component,
            message,
            data: data ? JSON.stringify(data) : null
        };

        // 格式化日志条目
        const formattedEntry = this.formatLogEntry(logEntry);

        try {
            // 写入日志文件
            await this.writeToFile(formattedEntry);

            // 控制台输出（带颜色）
            this.consoleLog(logEntry);

        } catch (error) {
            console.error('写入日志失败:', error);
        }
    }

    /**
     * 格式化日志条目
     * @param {Object} logEntry - 日志条目
     * @returns {string} 格式化后的日志字符串
     */
    formatLogEntry(logEntry) {
        const { timestamp, level, component, message, data } = logEntry;
        // timestamp 现在已经是北京时间格式 "YYYY-MM-DD HH:mm:ss.sss"，直接使用

        let formatted = `[${timestamp}] [${level.padEnd(5)}] ${component}: ${message}`;

        if (data) {
            formatted += ` | 数据: ${data}`;
        }

        return formatted + '\n';
    }

    /**
     * 控制台输出日志
     * @param {Object} logEntry - 日志条目
     */
    consoleLog(logEntry) {
        const { level, component, message } = logEntry;
        const levelConfig = this.levels[level];
        const coloredLevel = `${levelConfig.color}[${level}]${this.resetColor}`;

        console.log(`${coloredLevel} ${component}: ${message}`);
    }

    /**
     * 写入日志文件
     * @param {string} logEntry - 格式化的日志条目
     */
    async writeToFile(logEntry) {
        const today = this.loggerConfig.getBeijingDateString(); // 使用北京时间日期 YYYY-MM-DD
        const logFileName = `heartbeat-${today}.log`;
        const logFilePath = path.join(this.logDir, logFileName);

        try {
            // 检查文件大小
            const shouldRotate = await this.shouldRotateFile(logFilePath);
            const actualFilePath = shouldRotate ? await this.rotateLogFile(logFilePath) : logFilePath;

            // 追加写入日志
            await fs.appendFile(actualFilePath, logEntry, 'utf8');

        } catch (error) {
            console.error('写入日志文件失败:', error);
        }
    }

    /**
     * 检查是否需要轮转日志文件
     * @param {string} filePath - 文件路径
     * @returns {Promise<boolean>} 是否需要轮转
     */
    async shouldRotateFile(filePath) {
        try {
            const stats = await fs.stat(filePath);
            return stats.size >= this.maxFileSize;
        } catch (error) {
            // 文件不存在，不需要轮转
            return false;
        }
    }

    /**
     * 轮转日志文件
     * @param {string} originalPath - 原始文件路径
     * @returns {Promise<string>} 新文件路径
     */
    async rotateLogFile(originalPath) {
        const dir = path.dirname(originalPath);
        const basename = path.basename(originalPath, '.log');
        const timestamp = this.getBeijingTimestampForFile(); // 使用北京时间时间戳

        // 重命名当前文件
        const rotatedPath = path.join(dir, `${basename}-${timestamp}.log`);
        await fs.rename(originalPath, rotatedPath);

        // 返回原始路径用于新日志
        return originalPath;
    }

    /**
     * 清理过期日志
     */
    async cleanOldLogs() {
        try {
            const files = await fs.readdir(this.logDir);
            const cutoffDate = new Date();
            cutoffDate.setDate(cutoffDate.getDate() - this.retentionDays);

            for (const file of files) {
                if (!file.startsWith('heartbeat-') || !file.endsWith('.log')) {
                    continue;
                }

                const filePath = path.join(this.logDir, file);
                const stats = await fs.stat(filePath);

                if (stats.mtime < cutoffDate) {
                    await fs.unlink(filePath);
                    console.log(`已删除过期日志文件: ${file}`);
                }
            }
        } catch (error) {
            console.error('清理过期日志失败:', error);
        }
    }

    /**
     * 获取日志文件列表
     * @returns {Promise<Array>} 日志文件列表
     */
    async getLogFiles() {
        try {
            const files = await fs.readdir(this.logDir);
            const logFiles = files
                .filter(file => file.startsWith('heartbeat-') && file.endsWith('.log'))
                .map(file => ({
                    name: file,
                    path: path.join(this.logDir, file),
                    size: 0,
                    modified: null
                }));

            // 获取文件详细信息
            for (const logFile of logFiles) {
                try {
                    const stats = await fs.stat(logFile.path);
                    logFile.size = stats.size;
                    logFile.modified = stats.mtime;
                } catch (error) {
                    console.error(`获取文件信息失败: ${logFile.name}`, error);
                }
            }

            // 按修改时间排序
            return logFiles.sort((a, b) => b.modified - a.modified);

        } catch (error) {
            console.error('获取日志文件列表失败:', error);
            return [];
        }
    }

    /**
     * 读取日志文件内容
     * @param {string} fileName - 文件名
     * @param {number} lines - 读取行数（从末尾开始）
     * @returns {Promise<Array>} 日志行数组
     */
    async readLogFile(fileName, lines = 100) {
        try {
            const filePath = path.join(this.logDir, fileName);
            const content = await fs.readFile(filePath, 'utf8');
            const logLines = content.trim().split('\n');

            // 返回最后N行
            return logLines.slice(-lines).filter(line => line.trim());

        } catch (error) {
            console.error(`读取日志文件失败: ${fileName}`, error);
            return [];
        }
    }

    /**
     * 搜索日志
     * @param {string} keyword - 搜索关键词
     * @param {string} level - 日志级别过滤
     * @param {Date} startDate - 开始日期
     * @param {Date} endDate - 结束日期
     * @returns {Promise<Array>} 搜索结果
     */
    async searchLogs(keyword, level = null, startDate = null, endDate = null) {
        try {
            const logFiles = await this.getLogFiles();
            const results = [];

            for (const logFile of logFiles) {
                const lines = await this.readLogFile(logFile.name);

                for (const line of lines) {
                    // 解析日志行
                    const match = line.match(/^\[([^\]]+)\] \[([^\]]+)\] ([^:]+): (.+)$/);
                    if (!match) continue;

                    const [, timestamp, logLevel, component, message] = match;
                    const logDate = new Date(timestamp);

                    // 应用过滤条件
                    if (level && logLevel.trim() !== level) continue;
                    if (startDate && logDate < startDate) continue;
                    if (endDate && logDate > endDate) continue;
                    if (keyword && !line.toLowerCase().includes(keyword.toLowerCase())) continue;

                    results.push({
                        timestamp,
                        level: logLevel.trim(),
                        component,
                        message,
                        file: logFile.name,
                        line
                    });
                }
            }

            return results.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

        } catch (error) {
            console.error('搜索日志失败:', error);
            return [];
        }
    }

    /**
     * 设置日志级别
     * @param {string} level - 日志级别
     */
    setLevel(level) {
        if (this.levels[level]) {
            this.currentLevel = level;
        }
    }

    /**
     * 获取日志统计信息
     * @returns {Promise<Object>} 统计信息
     */
    async getStats() {
        try {
            const logFiles = await this.getLogFiles();
            const totalSize = logFiles.reduce((sum, file) => sum + file.size, 0);

            return {
                fileCount: logFiles.length,
                totalSize: totalSize,
                totalSizeMB: (totalSize / (1024 * 1024)).toFixed(2),
                oldestFile: logFiles.length > 0 ? logFiles[logFiles.length - 1].name : null,
                newestFile: logFiles.length > 0 ? logFiles[0].name : null,
                logDir: this.logDir
            };
        } catch (error) {
            console.error('获取日志统计失败:', error);
            return null;
        }
    }

    /**
     * 获取北京时间时间戳用于文件名（格式：YYYY-MM-DDTHH-mm-ss-sssZ）
     * @returns {string} 格式化的北京时间戳
     */
    getBeijingTimestampForFile() {
        const beijingTime = this.loggerConfig.getBeijingTime();
        return this.loggerConfig.formatBeijingTime(beijingTime).replace(/[:\s.]/g, '-');
    }
}

module.exports = HeartbeatLogger;
