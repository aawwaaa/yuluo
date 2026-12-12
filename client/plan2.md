添加托盘图标tray.rs，点击时: 若有pet则激活，否则弹出右键菜单

右键菜单:

  `实例`: 所有instance, 点击打开对应InstanceView(非pet), 参见@protocol/base.ts: ClientBusIInstanceManager(使用全局单例ClientBus, 现阶段可考虑在main中)

  `配置`: 打开配置界面

图标见icon.svg



实现图形化配置界面（windows/config），只用实现配置功能（CURD），不需要美观，左右文件管理器式结构即可