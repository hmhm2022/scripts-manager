const { exec } = require('child_process');
const path = require('path');

/**
 * 环境检测器 - 动态检测脚本运行环境
 * 支持Python、Node.js、TypeScript、PowerShell、Bash等环境
 */
class EnvironmentChecker {
    constructor() {
        this.cache = new Map(); // 检测结果缓存
        this.cacheTimeout = 5 * 60 * 1000; // 5分钟缓存有效期
        
        // 环境检测配置映射
        this.environmentMapping = {
            'python': {
                commands: ['python --version', 'python3 --version'],
                timeout: 5000,
                pattern: /Python\s+(\d+\.\d+\.\d+)/i,
                description: 'Python环境'
            },
            'javascript': {
                commands: ['node --version'],
                timeout: 5000,
                pattern: /v(\d+\.\d+\.\d+)/,
                description: 'Node.js环境'
            },
            'typescript': {
                commands: ['ts-node --version'],
                timeout: 5000,
                pattern: /Version\s+(\d+\.\d+\.\d+)|v(\d+\.\d+\.\d+)/i,
                description: 'TypeScript环境'
            },
            'powershell': {
                commands: ['powershell -Command "Get-Host | Select-Object Version"'],
                timeout: 5000,
                pattern: /(\d+\.\d+)/,
                description: 'PowerShell环境'
            },
            'bash': {
                commands: ['bash --version'],
                timeout: 5000,
                pattern: /version\s+(\d+\.\d+)/i,
                description: 'Bash环境'
            }
        };
    }

    /**
     * 根据脚本类型确定需要检测的环境
     * @param {Array} scriptTypes - 脚本类型数组
     * @returns {Array} 需要检测的环境类型
     */
    getRequiredEnvironments(scriptTypes) {
        const environmentTypes = new Set();
        
        for (const scriptType of scriptTypes) {
            const ext = path.extname(scriptType).toLowerCase();
            
            switch (ext) {
                case '.py':
                case '.pyw':
                    environmentTypes.add('python');
                    break;
                case '.js':
                case '.mjs':
                    environmentTypes.add('javascript');
                    break;
                case '.ts':
                    environmentTypes.add('typescript');
                    environmentTypes.add('javascript'); // TypeScript需要Node.js
                    break;
                case '.ps1':
                    environmentTypes.add('powershell');
                    break;
                case '.sh':
                    environmentTypes.add('bash');
                    break;
                default:
                    // 对于未知类型，尝试从文件名推断
                    if (scriptType.includes('python') || scriptType.includes('py')) {
                        environmentTypes.add('python');
                    } else if (scriptType.includes('node') || scriptType.includes('js')) {
                        environmentTypes.add('javascript');
                    }
                    break;
            }
        }
        
        return Array.from(environmentTypes);
    }

    /**
     * 检测单个环境
     * @param {string} envType - 环境类型
     * @returns {Promise<Object>} 检测结果
     */
    async checkSingleEnvironment(envType) {
        const cacheKey = `env_${envType}`;
        const cached = this.cache.get(cacheKey);
        
        // 检查缓存
        if (cached && (Date.now() - cached.timestamp) < this.cacheTimeout) {
            return cached.result;
        }

        const config = this.environmentMapping[envType];
        if (!config) {
            return {
                available: false,
                error: `不支持的环境类型: ${envType}`,
                version: null,
                description: envType
            };
        }

        // 尝试所有可能的命令
        for (const command of config.commands) {
            try {
                const result = await this.executeCommand(command, config.timeout);
                if (result.success) {
                    const versionMatch = result.output.match(config.pattern);
                    const version = versionMatch ? (versionMatch[1] || versionMatch[2] || versionMatch[0]) : '未知版本';
                    
                    const envResult = {
                        available: true,
                        version: version,
                        command: command,
                        description: config.description,
                        output: result.output.trim()
                    };

                    // 缓存结果
                    this.cache.set(cacheKey, {
                        result: envResult,
                        timestamp: Date.now()
                    });

                    return envResult;
                }
            } catch (error) {
                // 继续尝试下一个命令
                continue;
            }
        }

        // 所有命令都失败
        const failResult = {
            available: false,
            error: `${config.description}不可用`,
            version: null,
            description: config.description
        };

        // 缓存失败结果（较短的缓存时间）
        this.cache.set(cacheKey, {
            result: failResult,
            timestamp: Date.now()
        });

        return failResult;
    }

    /**
     * 执行命令并返回结果
     * @param {string} command - 要执行的命令
     * @param {number} timeout - 超时时间
     * @returns {Promise<Object>} 执行结果
     */
    executeCommand(command, timeout) {
        return new Promise((resolve) => {
            exec(command, { timeout, encoding: 'utf8' }, (error, stdout, stderr) => {
                if (error) {
                    resolve({
                        success: false,
                        error: error.message,
                        output: stderr || stdout || ''
                    });
                } else {
                    resolve({
                        success: true,
                        output: stdout || stderr || '',
                        error: null
                    });
                }
            });
        });
    }

    /**
     * 检测多个环境（并行执行）
     * @param {Array} envTypes - 环境类型数组
     * @returns {Promise<Object>} 检测结果
     */
    async checkMultipleEnvironments(envTypes) {
        const startTime = Date.now();
        const promises = envTypes.map(envType => 
            this.checkSingleEnvironment(envType).catch(error => ({
                available: false,
                error: error.message,
                version: null,
                description: envType
            }))
        );

        const results = await Promise.all(promises);
        const environmentResults = {};
        const issues = [];

        // 整理结果
        envTypes.forEach((envType, index) => {
            const result = results[index];
            environmentResults[envType] = result;
            
            if (!result.available) {
                issues.push(`${result.description}: ${result.error}`);
            }
        });

        const allHealthy = issues.length === 0;
        const duration = Date.now() - startTime;

        return {
            healthy: allHealthy,
            environments: environmentResults,
            issues: issues,
            checkedCount: envTypes.length,
            availableCount: results.filter(r => r.available).length,
            duration: duration,
            timestamp: new Date().toISOString()
        };
    }

    /**
     * 根据脚本路径动态检测环境
     * @param {Array} scriptPaths - 脚本路径数组
     * @returns {Promise<Object>} 检测结果
     */
    async checkEnvironmentsForScripts(scriptPaths) {
        if (!scriptPaths || scriptPaths.length === 0) {
            return {
                healthy: true,
                environments: {},
                issues: [],
                checkedCount: 0,
                availableCount: 0,
                duration: 0,
                timestamp: new Date().toISOString()
            };
        }

        const requiredEnvironments = this.getRequiredEnvironments(scriptPaths);
        return await this.checkMultipleEnvironments(requiredEnvironments);
    }

    /**
     * 清理过期缓存
     */
    cleanExpiredCache() {
        const now = Date.now();
        for (const [key, value] of this.cache.entries()) {
            if (now - value.timestamp > this.cacheTimeout) {
                this.cache.delete(key);
            }
        }
    }

    /**
     * 获取缓存统计信息
     * @returns {Object} 缓存统计
     */
    getCacheStats() {
        return {
            size: this.cache.size,
            entries: Array.from(this.cache.keys())
        };
    }

    /**
     * 清空所有缓存
     */
    clearCache() {
        this.cache.clear();
    }

    /**
     * 测试方法 - 检测所有支持的环境
     * @returns {Promise<Object>} 测试结果
     */
    async testAllEnvironments() {
        const allEnvTypes = Object.keys(this.environmentMapping);
        return await this.checkMultipleEnvironments(allEnvTypes);
    }
}

module.exports = EnvironmentChecker;
