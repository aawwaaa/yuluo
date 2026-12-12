实现消息在一段时间后自动移除的功能：

c = config.message_auto_remove (= 60, 默认值)
conversation 每条append_message后 c 秒后将消息移除（带向上淡出动画）