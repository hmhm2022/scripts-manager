const fs = require('fs').promises;
const path = require('path');
const { app } = require('electron');
const os = require('os');
const HeartbeatMonitor = require('./heartbeat-monitor');

/**
 * 轻量级定时任务调度器
 * 专为个人脚本启动器设计，提供简单实用的定时功能
 */
class TaskScheduler {
  constructor(scriptExecutor, scriptManager, tray = null) {
    this.scriptExecutor = scriptExecutor;
    this.scriptManager = scriptManager;
    this.tasks = new Map(); // 存储任务配置
    this.timers = new Map(); // 存储定时器
    this.tray = tray; // 托盘引用

    // 在便携版中使用用户目录存储数据
    const userDataPath = app.getPath('userData') || path.join(os.homedir(), '.script-manager');
    this.dataFile = path.join(userDataPath, 'tasks.json');
    this.isRunning = false;
    this.heartbeatEnabled = false;
    this.heartbeatInitFailed = false;
    // 明确的用户意图：用户在配置中显式禁用心跳后，自动恢复流程不得再拉活
    this.heartbeatDisabledByUser = false;

    // 初始化心跳监控器（但不立即启动）
    this.heartbeatMonitor = new HeartbeatMonitor(this, tray);

    this.init();
  }

  async init() {
    await this.loadTasks();
    await this.startScheduler();
  }

  /**
   * 加载任务配置
   */
  async loadTasks() {
    try {
      // 确保数据目录存在
      const dataDir = path.dirname(this.dataFile);
      await fs.mkdir(dataDir, { recursive: true });

      // 尝试读取任务文件
      try {
        const data = await fs.readFile(this.dataFile, 'utf8');
        const tasks = JSON.parse(data);

        tasks.forEach(task => {
          // 为现有任务添加 lastResult 字段兼容性
          if (!task.hasOwnProperty('lastResult')) {
            task.lastResult = null;
          }
          this.tasks.set(task.id, task);
        });

        console.log(`TaskScheduler: 加载了 ${tasks.length} 个定时任务`);
      } catch (error) {
        if (error.code === 'ENOENT') {
          // 文件不存在，创建空任务列表
          await this.saveTasks();
          console.log('TaskScheduler: 创建了新的任务配置文件');
        } else {
          throw error;
        }
      }
    } catch (error) {
      console.error('TaskScheduler: 加载任务失败:', error);
    }
  }

  /**
   * 保存任务配置
   */
  async saveTasks() {
    try {
      const tasks = Array.from(this.tasks.values());
      await fs.writeFile(this.dataFile, JSON.stringify(tasks, null, 2), 'utf8');
    } catch (error) {
      console.error('TaskScheduler: 保存任务失败:', error);
      throw error;
    }
  }

  /**
   * 启动调度器
   */
  async startScheduler() {
    if (this.isRunning) return true;

    try {
      // 为所有启用的任务设置定时器
      this.tasks.forEach(task => {
        if (task.enabled) {
          this.scheduleTask(task);
        }
      });

      // 心跳监控 start() 会立即执行首次 performHeartbeat 并读取 getStatus().isRunning，
      // 因此需先置为运行中；心跳初始化内部已兜底，失败只降级心跳，不影响任务调度
      this.isRunning = true;

      // 检查设置并启动心跳监控（失败不抛出，任务定时器保留）
      await this.initializeHeartbeatMonitor();

      console.log('TaskScheduler: 调度器已启动');
      return true;
    } catch (error) {
      console.error('TaskScheduler: 调度器启动失败:', error);
      await this.resetRuntimeState();
      return false;
    }
  }

  /**
   * 复位运行状态并清理定时器与心跳监控残留
   */
  async resetRuntimeState() {
    this.isRunning = false;
    this.heartbeatEnabled = false;
    this.heartbeatInitFailed = false;

    this.timers.forEach(timer => {
      clearTimeout(timer);
    });
    this.timers.clear();

    try {
      await this.heartbeatMonitor.stop();
    } catch (error) {
      console.error('TaskScheduler: 清理心跳监控失败:', error);
    }
  }

  /**
   * 初始化心跳监控器
   */
  async initializeHeartbeatMonitor() {
    this.heartbeatInitFailed = false;
    try {
      // 获取设置管理器
      const SettingsManager = require('./settings-manager');
      const settingsManager = new SettingsManager();
      const settingsResult = await settingsManager.loadSettings();

      if (!settingsResult || !settingsResult.success || !settingsResult.settings) {
        console.error('TaskScheduler: 读取心跳监控设置失败，心跳监控按关闭处理:', settingsResult?.error || '设置数据无效');
        this.heartbeatInitFailed = true;
        this.heartbeatEnabled = false;
        await this.heartbeatMonitor.stop();
        return false;
      }

      // 启动前应用完整配置，确保首次检查使用用户保存的值
      const settings = settingsResult.settings;
      if (!this.heartbeatMonitor.updateConfig(settings)) {
        throw new Error('应用心跳监控设置失败');
      }

      // 持久化配置里的 heartbeatEnabled=false 属于明确的用户禁用意图
      if (settings.heartbeatEnabled === false) {
        this.heartbeatDisabledByUser = true;
      }

      // 用户本轮已显式禁用（可能尚未落盘）优先，避免恢复流程重新拉活心跳
      if (this.heartbeatDisabledByUser) {
        this.heartbeatEnabled = false;
        await this.heartbeatMonitor.stop();
        console.log('TaskScheduler: 用户已显式禁用心跳监控，跳过启动');
        return true;
      }

      this.heartbeatEnabled = !!settings.heartbeatEnabled;

      if (settings.heartbeatEnabled) {
        // 启动心跳监控
        await this.heartbeatMonitor.start();
        if (!this.heartbeatMonitor.isRunning) {
          throw new Error('心跳监控启动失败');
        }
        console.log('TaskScheduler: 心跳监控已启动');
      } else {
        console.log('TaskScheduler: 心跳监控已禁用，跳过启动');
      }
      return true;
    } catch (error) {
      console.error('TaskScheduler: 初始化心跳监控失败，心跳监控按关闭处理:', error);
      this.heartbeatInitFailed = true;
      this.heartbeatEnabled = false;
      try {
        await this.heartbeatMonitor.stop();
      } catch (stopError) {
        console.error('TaskScheduler: 清理心跳监控失败:', stopError);
      }
      return false;
    }
  }

  /**
   * 停止调度器
   */
  async stopScheduler() {
    this.isRunning = false;

    // 清除所有定时器
    this.timers.forEach(timer => {
      clearTimeout(timer);
    });
    this.timers.clear();

    // 停止心跳监控
    try {
      await this.heartbeatMonitor.stop();
      console.log('TaskScheduler: 心跳监控已停止');
    } catch (error) {
      console.error('TaskScheduler: 停止心跳监控失败:', error);
    }

    console.log('TaskScheduler: 调度器已停止');
  }

  /**
   * 创建定时任务
   */
  async createTask(taskData) {
    try {
      // 如果没有提供任务名称，尝试使用脚本文件名
      let taskName = taskData.name;
      if (!taskName) {
        // 获取脚本数据
        const scriptData = await this.getScriptData(taskData.scriptId);
        if (scriptData && scriptData.path) {
          // 从路径中提取文件名作为任务名称
          taskName = this.getFileNameFromPath(scriptData.path);
        }

        // 如果仍然无法获取名称，使用默认命名方式
        if (!taskName) {
          taskName = `脚本${taskData.scriptId}的定时任务`;
        }
      }

      const task = {
        id: this.generateTaskId(),
        scriptId: taskData.scriptId,
        name: taskName,
        schedule: taskData.schedule, // { type: 'interval', value: 3600000 } 或 { type: 'daily', time: '09:00' }
        enabled: true,
        createdAt: new Date().toISOString(),
        lastRun: null,
        nextRun: this.calculateNextRun(taskData.schedule),
        runCount: 0,
        lastResult: null // 添加执行结果字段
      };

      this.tasks.set(task.id, task);
      await this.saveTasks();

      if (task.enabled && this.isRunning) {
        this.scheduleTask(task);
      }

      return { success: true, task };
    } catch (error) {
      console.error('TaskScheduler: 创建任务失败:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * 更新任务
   */
  async updateTask(taskId, updates) {
    try {
      const task = this.tasks.get(taskId);
      if (!task) {
        return { success: false, error: '任务不存在' };
      }

      // 更新任务配置
      Object.assign(task, updates);
      task.updatedAt = new Date().toISOString();

      // 重新计算下次运行时间
      if (updates.schedule) {
        task.nextRun = this.calculateNextRun(updates.schedule);
      }

      await this.saveTasks();

      // 重新调度任务
      this.unscheduleTask(taskId);
      if (task.enabled && this.isRunning) {
        this.scheduleTask(task);
      }

      return { success: true, task };
    } catch (error) {
      console.error('TaskScheduler: 更新任务失败:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * 删除任务
   */
  async deleteTask(taskId) {
    try {
      this.unscheduleTask(taskId);
      this.tasks.delete(taskId);
      await this.saveTasks();

      return { success: true };
    } catch (error) {
      console.error('TaskScheduler: 删除任务失败:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * 删除指定脚本的所有相关任务
   */
  async deleteTasksByScript(scriptId) {
    try {
      const tasksToDelete = [];

      // 查找所有相关任务
      this.tasks.forEach(task => {
        if (task.scriptId === scriptId) {
          tasksToDelete.push(task);
        }
      });

      // 删除找到的任务
      let deletedCount = 0;
      for (const task of tasksToDelete) {
        this.unscheduleTask(task.id);
        this.tasks.delete(task.id);
        deletedCount++;
        console.log(`TaskScheduler: 删除脚本 ${scriptId} 的任务: ${task.name}`);
      }

      // 保存更改
      if (deletedCount > 0) {
        await this.saveTasks();
      }

      return {
        success: true,
        deletedCount,
        message: `已删除 ${deletedCount} 个相关任务`
      };
    } catch (error) {
      console.error('TaskScheduler: 删除脚本任务失败:', error);
      return { success: false, error: error.message, deletedCount: 0 };
    }
  }

  /**
   * 获取所有任务
   */
  getTasks() {
    return Array.from(this.tasks.values());
  }

  /**
   * 获取脚本的定时任务
   */
  getTasksByScript(scriptId) {
    return this.getTasks().filter(task => task.scriptId === scriptId);
  }

  /**
   * 启用/禁用任务
   */
  async toggleTask(taskId, enabled) {
    return await this.updateTask(taskId, { enabled });
  }

  /**
   * 立即执行任务
   */
  async runTaskNow(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) {
      return { success: false, error: '任务不存在' };
    }

    return await this.executeTask(task);
  }

  /**
   * 调度单个任务
   */
  scheduleTask(task) {
    const now = new Date();
    const nextRun = new Date(task.nextRun);
    const delay = nextRun.getTime() - now.getTime();

    // 清除现有的定时器
    this.unscheduleTask(task.id);

    if (delay <= 0) {
      // 如果时间已过，重新计算下次运行时间
      task.nextRun = this.calculateNextRun(task.schedule);
      this.saveTasks(); // 保存更新的时间

      // 重新调度
      this.scheduleTask(task);
      return;
    }

    const timer = setTimeout(() => {
      this.executeTask(task);
    }, delay);

    this.timers.set(task.id, timer);
    console.log(`TaskScheduler: 任务 ${task.name} 已调度，将在 ${nextRun.toLocaleString()} 执行`);
  }

  /**
   * 取消调度任务
   */
  unscheduleTask(taskId) {
    const timer = this.timers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(taskId);
    }
  }

  /**
   * 执行任务
   */
  async executeTask(task) {
    const startTime = new Date();

    try {
      console.log(`TaskScheduler: 开始执行任务 ${task.name}`);

      // 获取脚本信息
      const scriptData = await this.getScriptData(task.scriptId);
      if (!scriptData) {
        throw new Error(`脚本 ID ${task.scriptId} 不存在`);
      }

      // 更新任务状态
      task.lastRun = startTime.toISOString();
      task.runCount++;
      task.nextRun = this.calculateNextRun(task.schedule);

      // 执行脚本 - 使用原始脚本数据，不修改name避免Windows命令问题
      const result = await this.scriptExecutor.launchScript(task.scriptId, scriptData);

      // 计算执行持续时间
      const endTime = new Date();
      const duration = endTime.getTime() - startTime.getTime();

      // 保存执行结果
      task.lastResult = {
        success: result.success,
        message: result.success ? (result.message || '执行成功') : (result.error || '执行失败'),
        timestamp: endTime.toISOString(),
        duration: duration
      };

      try {
        await this.saveTasks();
      } catch (saveError) {
        // 结果写盘失败不能改变脚本的实际执行结果
        console.error(`TaskScheduler: 保存任务 ${task.name} 执行结果失败:`, saveError);
      }

      console.log(`TaskScheduler: 任务 ${task.name} 执行完成:`, result.success ? '成功' : '失败');

      return result;
    } catch (error) {
      console.error(`TaskScheduler: 执行任务 ${task.name} 失败:`, error);

      // 计算执行持续时间
      const endTime = new Date();
      const duration = endTime.getTime() - startTime.getTime();

      // 保存执行失败结果
      task.lastResult = {
        success: false,
        message: error.message || '执行异常',
        timestamp: endTime.toISOString(),
        duration: duration
      };

      try {
        await this.saveTasks();
      } catch (saveError) {
        console.error(`TaskScheduler: 保存任务 ${task.name} 失败结果失败:`, saveError);
      }

      return { success: false, error: error.message };
    } finally {
      // 无论脚本执行或结果保存是否成功，都只重新调度一次
      if (task.enabled && this.isRunning) {
        this.scheduleTask(task);
      }
    }
  }

  /**
   * 获取脚本数据
   */
  async getScriptData(scriptId) {
    try {
      if (this.scriptManager && this.scriptManager.getScript) {
        return await this.scriptManager.getScript(scriptId);
      }

      // 如果没有scriptManager，直接从文件读取
      const userDataPath = app.getPath('userData') || path.join(os.homedir(), '.script-manager');
      const scriptsFile = path.join(userDataPath, 'scripts.json');
      const data = await fs.readFile(scriptsFile, 'utf8');
      const scripts = JSON.parse(data);

      return scripts.find(script => script.id === scriptId);
    } catch (error) {
      console.error('获取脚本数据失败:', error);
      return null;
    }
  }

  /**
   * 计算下次运行时间
   */
  calculateNextRun(schedule) {
    const now = new Date();

    switch (schedule.type) {
      case 'interval':
        // 间隔执行（毫秒）
        return new Date(now.getTime() + schedule.value);

      case 'daily':
        // 每日定时执行
        const [hours, minutes] = schedule.time.split(':').map(Number);
        const nextRun = new Date(now);
        nextRun.setHours(hours, minutes, 0, 0);

        // 如果今天的时间已过，设置为明天
        if (nextRun <= now) {
          nextRun.setDate(nextRun.getDate() + 1);
        }

        return nextRun;

      case 'weekly':
        // 每周定时执行
        const targetDay = schedule.day; // 0-6 (周日到周六)
        const [weekHours, weekMinutes] = schedule.time.split(':').map(Number);
        const weeklyNext = new Date(now);

        weeklyNext.setHours(weekHours, weekMinutes, 0, 0);

        const daysUntilTarget = (targetDay - now.getDay() + 7) % 7;
        if (daysUntilTarget === 0 && weeklyNext <= now) {
          weeklyNext.setDate(weeklyNext.getDate() + 7);
        } else {
          weeklyNext.setDate(weeklyNext.getDate() + daysUntilTarget);
        }

        return weeklyNext;

      default:
        throw new Error(`不支持的调度类型: ${schedule.type}`);
    }
  }

  /**
   * 生成任务ID
   */
  generateTaskId() {
    return `task_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
  }

  /**
   * 从文件路径中提取文件名（不包括扩展名）
   */
  getFileNameFromPath(filePath) {
    if (!filePath) return '';

    // 提取文件名（带扩展名）
    const fileName = path.basename(filePath);

    // 去除扩展名
    return path.parse(fileName).name;
  }

  /**
   * 获取调度器状态
   */
  getStatus() {
    return {
      isRunning: this.isRunning,
      totalTasks: this.tasks.size,
      activeTasks: Array.from(this.tasks.values()).filter(t => t.enabled).length,
      scheduledTasks: this.timers.size
    };
  }

  /**
   * 重启调度器（用于心跳监控恢复）
   * @returns {Promise<{success: boolean, message: string}>} 重启结果，重启后校验调度器状态
   */
  async restart() {
    console.log('TaskScheduler: 开始重启调度器');
    // 初始化失败也算「本应开启心跳」，否则无法区分「初始化失败」与「配置禁用」；
    // 但用户显式禁用优先，任何情况下都不得在自动恢复中重新拉起心跳
    const shouldKeepHeartbeat =
      !this.heartbeatDisabledByUser &&
      (this.heartbeatEnabled || this.heartbeatInitFailed || this.heartbeatMonitor?.isRunning === true);

    /**
     * 恢复心跳监控
     * @returns {Promise<boolean>} 恢复后心跳监控是否确实在运行（无需保留心跳时视为成功）
     */
    const restoreHeartbeat = async () => {
      // 重新确认用户意图：restart() 的停止/等待窗口内用户可能刚禁用了心跳
      if (this.heartbeatDisabledByUser) {
        return true;
      }
      if (!shouldKeepHeartbeat || !this.heartbeatMonitor) {
        return true;
      }
      try {
        this.heartbeatEnabled = true;
        if (!this.heartbeatMonitor.isRunning) {
          await this.heartbeatMonitor.start();
        }
        // 启动期间用户又禁用了心跳：保持停止，不回写用户设置
        if (this.heartbeatDisabledByUser) {
          try {
            await this.heartbeatMonitor.stop();
          } catch (stopError) {
            console.error('TaskScheduler: 停用心跳监控失败:', stopError);
          }
          this.heartbeatEnabled = false;
          return true;
        }
        if (!this.heartbeatMonitor.isRunning) {
          this.heartbeatEnabled = false;
          this.heartbeatInitFailed = true;
          console.error('TaskScheduler: 重启后恢复心跳监控失败');
          return false;
        }
        this.heartbeatInitFailed = false;
        return true;
      } catch (error) {
        this.heartbeatEnabled = false;
        this.heartbeatInitFailed = true;
        console.error('TaskScheduler: 重启后恢复心跳监控失败:', error);
        return false;
      }
    };

    try {
      await this.stopScheduler();

      // 等待一小段时间确保完全停止
      await new Promise(resolve => setTimeout(resolve, 1000));

      const started = await this.startScheduler();

      // 重启后校验状态（含心跳监控），避免把失败当成恢复成功
      const status = this.getStatus();
      const schedulerOk = started && status.isRunning;
      const heartbeatOk =
        this.heartbeatDisabledByUser ||
        !shouldKeepHeartbeat ||
        this.heartbeatMonitor?.isRunning === true;
      if (schedulerOk && heartbeatOk) {
        console.log('TaskScheduler: 调度器重启完成');
        return { success: true, message: '调度器重启成功' };
      }

      if (schedulerOk && !heartbeatOk) {
        console.error('TaskScheduler: 心跳监控重启后仍未运行');
        const restored = await restoreHeartbeat();
        if (restored) {
          console.log('TaskScheduler: 调度器重启完成（心跳监控已恢复）');
          return { success: true, message: '调度器重启成功' };
        }
        return { success: false, message: '心跳监控重启后仍未运行' };
      }

      console.error('TaskScheduler: 调度器重启后仍未运行');
      await restoreHeartbeat();
      return { success: false, message: '调度器重启后仍未运行' };
    } catch (error) {
      console.error('TaskScheduler: 调度器重启失败:', error);
      await this.resetRuntimeState();
      await restoreHeartbeat();
      return { success: false, message: `调度器恢复失败: ${error.message}` };
    }
  }

  /**
   * 获取所有任务（用于心跳监控）
   */
  async getAllTasks() {
    return Array.from(this.tasks.values());
  }

  /**
   * 获取所有脚本（用于心跳监控）
   */
  async getAllScripts() {
    try {
      if (this.scriptManager && this.scriptManager.getScripts) {
        return await this.scriptManager.getScripts();
      }

      // 如果没有scriptManager，直接从文件读取
      const userDataPath = app.getPath('userData') || path.join(os.homedir(), '.script-manager');
      const scriptsFile = path.join(userDataPath, 'scripts.json');
      const data = await fs.readFile(scriptsFile, 'utf8');
      const scripts = JSON.parse(data);

      return scripts || [];
    } catch (error) {
      console.error('获取所有脚本失败:', error);
      return [];
    }
  }

  /**
   * 获取心跳监控状态
   */
  getHeartbeatStatus() {
    return this.heartbeatMonitor ? this.heartbeatMonitor.getStatus() : null;
  }

  /**
   * 同步心跳启用标志（供心跳监控器自行拉起后回调，保证标志与真实运行状态一致）
   */
  setHeartbeatEnabled(enabled) {
    this.heartbeatEnabled = !!enabled;
  }

  /**
   * 手动触发心跳检查
   */
  async triggerHeartbeatCheck() {
    if (this.heartbeatMonitor) {
      return await this.heartbeatMonitor.triggerManualCheck();
    }
    return null;
  }

  /**
   * 获取心跳历史
   */
  getHeartbeatHistory(limit = 20) {
    return this.heartbeatMonitor ? this.heartbeatMonitor.getHealthHistory(limit) : [];
  }

  /**
   * 设置托盘引用
   */
  setTray(tray) {
    this.tray = tray;
    if (this.heartbeatMonitor) {
      this.heartbeatMonitor.setTray(tray);
    }
  }

  /**
   * 模拟故障（用于测试）
   */
  simulateFailure(type) {
    if (this.heartbeatMonitor) {
      this.heartbeatMonitor.simulateFailure(type);
    }
  }

  /**
   * 重置模拟故障
   */
  resetSimulation(type = null) {
    if (this.heartbeatMonitor) {
      this.heartbeatMonitor.resetSimulation(type);
    }
  }

  /**
   * 更新心跳监控配置
   */
  async updateHeartbeatConfig(config) {
    try {
      if (!this.heartbeatMonitor) {
        console.error('TaskScheduler: 心跳监控器未初始化');
        return false;
      }

      const hasEnabledFlag = typeof config.heartbeatEnabled === 'boolean';
      if (hasEnabledFlag) {
        // 记录明确的用户意图：显式禁用后，自动恢复不得再拉活心跳
        this.heartbeatDisabledByUser = !config.heartbeatEnabled;
        this.heartbeatEnabled = !!config.heartbeatEnabled;
      }

      // 关闭时先停止，避免间隔变化触发的重启把监控再次打开
      const isCurrentlyRunning = this.heartbeatMonitor.isRunning;
      if (hasEnabledFlag && !config.heartbeatEnabled) {
        await this.heartbeatMonitor.stop();
        this.heartbeatEnabled = false;
        if (isCurrentlyRunning) {
          console.log('TaskScheduler: 心跳监控已禁用');
        }
      }

      // 启用前应用其他配置，首次检查才不会使用默认值
      if (!this.heartbeatMonitor.updateConfig(config)) {
        if (hasEnabledFlag) {
          this.heartbeatEnabled = !!this.heartbeatMonitor.isRunning;
        }
        return false;
      }

      if (hasEnabledFlag && config.heartbeatEnabled) {
        if (!isCurrentlyRunning) {
          await this.heartbeatMonitor.start();
        }
        if (!this.heartbeatMonitor.isRunning) {
          console.error('TaskScheduler: 心跳监控启动失败');
          this.heartbeatEnabled = false;
          try {
            await this.heartbeatMonitor.stop();
          } catch (stopError) {
            console.error('TaskScheduler: 清理心跳监控失败:', stopError);
          }
          return false;
        }
        this.heartbeatEnabled = true;
        if (!isCurrentlyRunning) {
          console.log('TaskScheduler: 心跳监控已启用');
        }
      } else if (hasEnabledFlag) {
        this.heartbeatEnabled = !!this.heartbeatMonitor.isRunning;
      }

      this.heartbeatInitFailed = false;
      return true;
    } catch (error) {
      console.error('TaskScheduler: 更新心跳监控配置失败:', error);
      if (this.heartbeatMonitor) {
        this.heartbeatEnabled = !!this.heartbeatMonitor.isRunning;
      }
      return false;
    }
  }
}

module.exports = TaskScheduler;
