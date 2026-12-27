/**
 * Jones tools served without work-log copy in `T3_MCP_TOOLS`. McpHttpServer's presentation
 * check accepts these names so upstream toolkits stay checked. Giving a tool copy in
 * `@t3tools/shared/t3McpToolPresentation` lets its entry here be removed.
 */
export type JonesUnpresentedT3McpToolId =
  | "bulletproof_timer"
  | "t3_timer_replica"
  | "device_fill"
  | "device_open_app"
  | "device_press"
  | "device_scroll"
  | "device_snapshot"
  | "pool_create"
  | "pool_drain"
  | "pool_set_target"
  | "pool_status"
  | "t3_delegate_task_lookup"
  | "t3_document_sections"
  | "t3_install_status"
  | "t3_source_history"
  | "t3_source_list"
  | "t3_source_read"
  | "t3_source_search"
  | "t3_task_continue"
  | "t3_thread_apply_service_tier"
  | "t3_thread_continuity"
  | "t3_thread_dependency_release"
  | "t3_thread_handoff"
  | "t3_thread_import"
  | "t3_thread_link"
  | "t3_thread_links"
  | "t3_thread_request_fulfill"
  | "t3_thread_request_move"
  | "t3_thread_request_observe"
  | "t3_thread_send_receipt"
  | "t3_thread_send_receipt_lookup"
  | "t3_thread_settle"
  | "task_list";
