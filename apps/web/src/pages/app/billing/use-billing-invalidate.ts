import { useQueryClient } from '@tanstack/react-query';

/**
 * 订阅操作终态后的缓存联动（18 前端篇 §2）：概览 / 用量 / AI 页额度三处同源刷新。
 * AC-18 快照写入让 AI 额度上限变化，AI 页「已用/上限」必须跟着失效重取。
 */
export function useBillingInvalidate(): () => void {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ['billing-subscription'] });
    void queryClient.invalidateQueries({ queryKey: ['billing-usage'] });
    void queryClient.invalidateQueries({ queryKey: ['ai-usage'] });
  };
}
