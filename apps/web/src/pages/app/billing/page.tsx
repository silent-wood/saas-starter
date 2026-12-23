import { usePermission } from '@/hooks/usePermission';
import { SubscriptionOverview } from './subscription-overview';
import { InvoiceCenter } from './invoice-center';
import { PageContainer } from '@ant-design/pro-components';

export default function BillingPage() {
  const { can } = usePermission();
  return (
    <PageContainer
      ghost
      header={{
        title: false,
        breadcrumb: {},
      }}
      tabList={[
        {
          key: 'overview',
          tab: '订阅概览',
          children: (
            <SubscriptionOverview
              canSubscribe={can('billing.subscribe')}
              canCancel={can('billing.cancel')}
            />
          ),
        },
        {
          key: 'invoices',
          tab: '账单中心',
          children: <InvoiceCenter canRefund={can('billing.subscribe')} />,
        },
      ]}
      className="bg-white px-4 ai-page-full"
    />
  );
}
