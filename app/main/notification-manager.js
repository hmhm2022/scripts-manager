const { Notification } = require('electron');
const path = require('path');
const { appLog } = require('./logger-config');

/**
 * 通知管理器 - 处理系统通知、托盘通知和应用内状态更新
 */
class NotificationManager {
    constructor(tray = null) {
        this.tray = tray;
        this.enabled = true; // 通知功能启用状态
        this.notificationHistory = []; // 通知历史记录
        this.maxHistorySize = 50; // 最大历史记录数量
        this.lastNotifications = new Map(); // 去重机制
        this.deduplicationWindow = 5 * 60 * 1000; // 5分钟去重窗口

        // 通知级别配置
        this.levels = {
            SUCCESS: { priority: 1, color: '#4CAF50', icon: '✅' },
            INFO: { priority: 2, color: '#2196F3', icon: 'ℹ️' },
            WARNING: { priority: 3, color: '#FF9800', icon: '⚠️' },
            ERROR: { priority: 4, color: '#F44336', icon: '❌' }
        };

        // 通知模板
        this.templates = {
            'environment_failure': {
                title: '{icon} {environment}环境异常',
                body: '{environment}环境不可用，请检查环境配置',
                level: 'ERROR'
            },
            'script_missing': {
                title: '{icon} 脚本文件丢失',
                body: '检测到脚本文件缺失：{scriptPath}',
                level: 'WARNING'
            },
            'scheduler_failure': {
                title: '{icon} 调度器异常',
                body: '任务调度器停止运行，正在重启调度服务',
                level: 'ERROR'
            },
            'scheduler_check_failed': {
                title: '{icon} 调度器检查失败',
                body: '调度器状态检查过程异常，请检查系统状态',
                level: 'ERROR'
            },
            'task_script_unlinked': {
                title: '{icon} 脚本关联异常',
                body: '任务 {taskName} 关联的脚本数据缺失，请检查任务配置',
                level: 'WARNING'
            },
            'script_check_timeout': {
                title: '{icon} 脚本检查超时',
                body: '任务 {taskName} 的脚本路径检查超时：{scriptPath}',
                level: 'WARNING'
            },
            'script_unreachable': {
                title: '{icon} 脚本文件无法访问',
                body: '任务 {taskName} 的脚本文件无法访问：{scriptPath}',
                level: 'WARNING'
            },
            'task_check_failed': {
                title: '{icon} 任务检查失败',
                body: '任务健康检查过程异常，请检查任务配置',
                level: 'ERROR'
            },
            'resource_memory_high': {
                title: '{icon} 内存使用过高',
                body: '应用内存使用量过高（{details}），建议关注内存使用情况',
                level: 'WARNING'
            },
            'resource_check_failed': {
                title: '{icon} 资源检查失败',
                body: '系统资源检查过程异常，请检查系统状态',
                level: 'ERROR'
            },
            'environment_check_failed': {
                title: '{icon} 环境检查失败',
                body: '环境依赖检查过程异常，请检查系统环境',
                level: 'ERROR'
            },
            'recovery_success': {
                title: '{icon} 系统自动恢复',
                body: '调度器已重新启动，系统恢复正常',
                level: 'SUCCESS'
            },
            'recovery_failed': {
                title: '{icon} 自动恢复失败',
                body: '{action}失败：{reason}',
                level: 'ERROR'
            },
            'heartbeat_failure': {
                title: '{icon} 心跳监控异常',
                body: '连续{count}次心跳检查失败，系统可能存在问题',
                level: 'ERROR'
            },
            'system_resources': {
                title: '{icon} 系统资源警告',
                body: '系统资源使用异常：{details}',
                level: 'WARNING'
            }
        };
    }

    /**
     * 设置托盘引用
     * @param {Tray} tray - 托盘对象
     */
    setTray(tray) {
        this.tray = tray;
    }

    /**
     * 设置通知功能启用状态
     * @param {boolean} enabled - 是否启用
     */
    setEnabled(enabled) {
        this.enabled = enabled;
        appLog.info(`NotificationManager: 通知功能已${enabled ? '启用' : '禁用'}`);
    }

    /**
     * 获取通知功能启用状态
     * @returns {boolean} 是否启用
     */
    isEnabled() {
        return this.enabled;
    }

    /**
     * 发送通知
     * @param {string} type - 通知类型
     * @param {Object} data - 通知数据
     * @param {Object} options - 通知选项
     * @returns {boolean} 是否成功发送
     */
    async sendNotification(type, data = {}, options = {}) {
        try {
            // 检查通知功能是否启用
            if (!this.enabled) {
                appLog.debug(`NotificationManager: 通知功能已禁用，跳过通知 - ${type}`);
                return false;
            }

            const template = this.templates[type];
            if (!template) {
                console.error(`未知的通知类型: ${type}`);
                return false;
            }

            const level = options.level || template.level;
            const levelConfig = this.levels[level];

            // 构建通知内容
            const notification = {
                type: type,
                level: level,
                title: this.formatTemplate(template.title, { ...data, icon: levelConfig.icon }),
                body: this.formatTemplate(template.body, data),
                timestamp: new Date().toISOString(),
                data: data
            };

            // 去重检查
            if (this.isDuplicate(notification)) {
                appLog.debug(`NotificationManager: 跳过重复通知 - ${type}`);
                return false;
            }

            let notificationSent = false;

            if (process.platform === 'win32') {
                // Windows 使用托盘气球，避免与系统通知重复显示
                notificationSent = this.sendTrayNotification(notification);
            } else {
                // Linux 和 macOS 使用可见的系统通知
                const systemNotificationSent = await this.sendSystemNotification(notification);
                const trayUpdated = this.tray ? this.sendTrayNotification(notification) : false;
                notificationSent = systemNotificationSent || trayUpdated;
            }

            // 记录通知历史
            this.addToHistory(notification);

            // 更新去重记录
            this.updateDeduplication(notification);

            appLog.info(`NotificationManager: 通知已发送 - ${notification.title}`);
            return notificationSent;

        } catch (error) {
            appLog.error('NotificationManager: 发送通知失败', error.message);
            return false;
        }
    }

    /**
     * 发送系统通知
     * @param {Object} notification - 通知对象
     * @returns {Promise<boolean>} 是否成功发送
     */
    async sendSystemNotification(notification) {
        try {
            // 检查通知权限
            if (!Notification.isSupported()) {
                console.warn('系统不支持通知');
                return false;
            }

            const systemNotification = new Notification({
                title: notification.title,
                body: notification.body,
                icon: this.getNotificationIcon(notification.level),
                silent: notification.level === 'INFO', // INFO级别静默通知
                urgency: this.getUrgency(notification.level)
            });

            // 添加点击事件处理
            systemNotification.on('click', () => {
                console.log(`用户点击了通知: ${notification.type}`);
                // 可以在这里添加点击通知后的处理逻辑
            });

            systemNotification.show();
            return true;

        } catch (error) {
            console.error('发送系统通知失败:', error);
            return false;
        }
    }

    /**
     * 发送托盘通知
     * @param {Object} notification - 通知对象
     * @returns {boolean} 是否成功发送
     */
    sendTrayNotification(notification) {
        try {
            console.log('尝试发送托盘通知:', {
                hasTray: !!this.tray,
                platform: process.platform,
                title: notification.title
            });

            if (!this.tray) {
                appLog.warn('NotificationManager: 托盘引用不存在，跳过托盘通知');
                return false;
            }

            // Windows平台的气球通知
            if (process.platform === 'win32') {
                appLog.debug('NotificationManager: 发送Windows托盘气球通知');
                try {
                    this.tray.displayBalloon({
                        title: notification.title,
                        content: notification.body,
                        iconType: this.getIconType(notification.level),
                        largeIcon: true,  // 使用大图标
                        noSound: false,   // 启用声音
                        respectQuietTime: false  // 不受勿扰模式影响
                    });
                    appLog.info('NotificationManager: 托盘气球通知已发送');

                    // 添加气球通知事件监听
                    this.tray.once('balloon-show', () => {
                        appLog.info('NotificationManager: 托盘气球通知已显示 - 将持续显示直到手动关闭');
                    });

                    this.tray.once('balloon-click', () => {
                        appLog.info('NotificationManager: 托盘气球通知被点击');
                        // 点击时可以执行一些操作，比如显示主窗口
                    });

                    // 移除自动关闭监听，让通知持续显示
                    // this.tray.once('balloon-closed', () => {
                    //     console.log('托盘气球通知已关闭');
                    // });

                    return true;
                } catch (balloonError) {
                    appLog.error('NotificationManager: 发送托盘气球通知失败', balloonError.message);
                    return false;
                }
            }

            // 其他平台更新托盘工具提示
            appLog.debug('NotificationManager: 更新托盘工具提示');
            this.tray.setToolTip(`${notification.title}\n${notification.body}`);
            return true;

        } catch (error) {
            appLog.error('NotificationManager: 发送托盘通知失败', error.message);
            return false;
        }
    }

    /**
     * 格式化通知模板
     * @param {string} template - 模板字符串
     * @param {Object} data - 数据对象
     * @returns {string} 格式化后的字符串
     */
    formatTemplate(template, data) {
        let result = template;
        for (const [key, value] of Object.entries(data)) {
            const placeholder = `{${key}}`;
            result = result.replace(new RegExp(placeholder, 'g'), value || '');
        }
        return result;
    }

    /**
     * 检查是否为重复通知
     * @param {Object} notification - 通知对象
     * @returns {boolean} 是否重复
     */
    isDuplicate(notification) {
        const key = `${notification.type}_${notification.level}`;
        const lastNotification = this.lastNotifications.get(key);

        if (!lastNotification) {
            return false;
        }

        const timeDiff = Date.now() - new Date(lastNotification.timestamp).getTime();
        return timeDiff < this.deduplicationWindow;
    }

    /**
     * 更新去重记录
     * @param {Object} notification - 通知对象
     */
    updateDeduplication(notification) {
        const key = `${notification.type}_${notification.level}`;
        this.lastNotifications.set(key, {
            timestamp: notification.timestamp,
            title: notification.title
        });
    }

    /**
     * 添加到通知历史
     * @param {Object} notification - 通知对象
     */
    addToHistory(notification) {
        this.notificationHistory.unshift(notification);

        // 限制历史记录大小
        if (this.notificationHistory.length > this.maxHistorySize) {
            this.notificationHistory = this.notificationHistory.slice(0, this.maxHistorySize);
        }
    }

    /**
     * 获取通知图标
     * @param {string} level - 通知级别
     * @returns {string} 图标路径
     */
    getNotificationIcon(level) {
        // 这里可以根据级别返回不同的图标路径
        // 暂时返回应用图标
        return path.join(__dirname, '../../assets/icon-16.png');
    }

    /**
     * 获取通知紧急程度
     * @param {string} level - 通知级别
     * @returns {string} 紧急程度
     */
    getUrgency(level) {
        switch (level) {
            case 'ERROR':
                return 'critical';
            case 'WARNING':
                return 'normal';
            case 'INFO':
            case 'SUCCESS':
            default:
                return 'low';
        }
    }

    /**
     * 获取图标类型（Windows托盘）
     * @param {string} level - 通知级别
     * @returns {string} 图标类型
     */
    getIconType(level) {
        switch (level) {
            case 'ERROR':
                return 'error';
            case 'WARNING':
                return 'warning';
            case 'SUCCESS':
                return 'info';
            default:
                return 'none';
        }
    }

    /**
     * 获取通知历史
     * @param {number} limit - 限制数量
     * @returns {Array} 通知历史
     */
    getHistory(limit = 20) {
        return this.notificationHistory.slice(0, limit);
    }

    /**
     * 清空通知历史
     */
    clearHistory() {
        this.notificationHistory = [];
    }

    /**
     * 获取通知统计
     * @returns {Object} 统计信息
     */
    getStats() {
        const stats = {
            total: this.notificationHistory.length,
            byLevel: {},
            byType: {},
            recent: this.notificationHistory.slice(0, 5)
        };

        // 按级别统计
        for (const notification of this.notificationHistory) {
            stats.byLevel[notification.level] = (stats.byLevel[notification.level] || 0) + 1;
            stats.byType[notification.type] = (stats.byType[notification.type] || 0) + 1;
        }

        return stats;
    }

    /**
     * 测试通知功能
     * @returns {Promise<boolean>} 测试结果
     */
    async testNotification() {
        return await this.sendNotification('recovery_success', {
            environment: 'Python',
            details: '这是一个测试通知'
        });
    }

    /**
     * 测试托盘通知功能
     * @returns {boolean} 测试结果
     */
    testTrayNotification() {
        appLog.info('NotificationManager: 开始测试托盘通知功能');
        const testNotification = {
            title: '🧪 测试托盘通知',
            body: '这是一个测试托盘通知，用于验证功能是否正常工作',
            level: 'INFO',
            timestamp: new Date().toISOString(),
            type: 'test'
        };

        return this.sendTrayNotification(testNotification);
    }
}

module.exports = NotificationManager;
