<template>
  <div class="min-h-screen bg-[#FAFBFC]">
    <!-- 加载状态 -->
    <div v-if="pageLoading" class="flex items-center justify-center py-20">
      <t-loading theme="circular" size="40px" text="加载中..." />
    </div>

    <!-- 主内容 -->
    <div v-else class="p-4 pb-24">
      <!-- 员工信息展示卡片（已注册员工） -->
      <div v-if="employeeInfo && !isEditing">
        <t-card class="mb-4 rounded-xl shadow-sm">
          <div class="flex items-center justify-between mb-4">
            <h2 class="text-lg font-medium text-gray-800">
              <i class="fa fa-user mr-2 text-[#4D6BFE]"></i>员工信息
            </h2>
            <span class="inline-flex items-center gap-1.5 text-sm text-[#6B7280]">
              <i
                class="inline-block h-1.5 w-1.5 rounded-full"
                :style="{ background: getApprovalStatusColor(employeeInfo.status) }"
              />
              {{ getApprovalStatusText(employeeInfo.status) }}
            </span>
          </div>

          <div class="space-y-4">
            <div class="flex items-center py-2 border-b border-gray-100">
              <span class="text-gray-500 w-24 shrink-0">姓名</span>
              <span class="text-gray-800 font-medium">{{ employeeInfo.employee_name }}</span>
            </div>
            <div class="flex items-center py-2 border-b border-gray-100">
              <span class="text-gray-500 w-24 shrink-0">联系电话</span>
              <span class="text-gray-800 font-medium tnum">{{ employeeInfo.employee_phonenumber }}</span>
            </div>
            <div class="flex flex-col py-2 border-b border-gray-100">
              <span class="text-gray-500 mb-2">所属门店</span>
              <div class="flex flex-wrap gap-2">
                <t-tag
                  v-for="storeName in getStoreNames(employeeInfo.store_info)"
                  :key="storeName"
                  theme="primary"
                  size="small"
                >
                  {{ storeName }}
                </t-tag>
              </div>
            </div>
            <div class="flex items-center py-2">
              <span class="text-gray-500 w-24 shrink-0">注册时间</span>
              <span class="text-gray-800 text-sm tnum">{{ formatTime(employeeInfo._ctime) }}</span>
            </div>
            <div class="flex items-center py-2">
              <span class="text-gray-500 w-24 shrink-0">修改时间</span>
              <span class="text-gray-800 text-sm tnum">{{ formatTime(employeeInfo._mtime) }}</span>
            </div>
            <!-- 账户绑定行（账户统一 Task 9，设计稿 §2）：展示当前绑定 + 异议入口。
                 accountMasked 是服务端掩码，前端不再自行掩码；bound 只在 active 时为 true。 -->
            <div
              v-if="identity && identity.bound"
              class="flex items-center justify-between gap-2 py-2"
            >
              <span class="text-gray-800 font-medium truncate">
                已绑定账户：{{ identity.accountMasked }}（{{ identity.boundVia === 'manual' ? '人工' : '自动' }}）
              </span>
              <t-button
                theme="danger"
                variant="text"
                size="small"
                class="shrink-0"
                @click="handleDispute"
              >
                这不是我
              </t-button>
            </div>
          </div>
        </t-card>

        <!-- 审批状态说明 -->
        <t-card v-if="employeeInfo.status === '待审批'" class="mb-4 rounded-xl shadow-sm bg-[#FFF7E6] border-[#F5E1B8]">
          <div class="flex items-start gap-3">
            <i class="fa fa-clock text-[#E08A00] text-xl mt-0.5"></i>
            <div class="text-sm text-gray-700">
              <p class="font-medium mb-1">您的信息正在审批中</p>
              <p class="text-gray-600">管理员将在1-3个工作日内完成审批，请耐心等待。</p>
            </div>
          </div>
        </t-card>

        <!-- 审批通过说明 -->
        <t-card v-else-if="employeeInfo.status === '通过'" class="mb-4 rounded-xl shadow-sm bg-[#EEF8F1] border-[#CFEFDC]">
          <div class="flex items-start gap-3">
            <i class="fa fa-check-circle text-[#0FA958] text-xl mt-0.5"></i>
            <div class="text-sm text-gray-700">
              <p class="font-medium mb-1">您的信息已审核通过</p>
              <p class="text-gray-600">您的门店员工身份已生效，可以正常使用系统功能。</p>
            </div>
          </div>
        </t-card>

        <!-- 审批驳回说明 -->
        <t-card v-else-if="employeeInfo.status === '驳回'" class="mb-4 rounded-xl shadow-sm bg-[#FDECEC] border-[#F5C6C6]">
          <div class="flex items-start gap-3">
            <i class="fa fa-times-circle text-[#E5484D] text-xl mt-0.5"></i>
            <div class="text-sm text-gray-700">
              <p class="font-medium mb-1">您的信息审核未通过</p>
              <p class="text-gray-600">请检查填写的信息是否正确，重新提交申请。</p>
            </div>
          </div>
        </t-card>

        <!-- 变更审批中（2026-12-17）：提交修改后档案还是旧的（审批通过才写回）。此前这里照旧显示
             旧信息卡和「编辑信息」，再点提交才报「您已有待审批的申请」——看起来像没提上。 -->
        <t-card v-if="hasPendingApproval" class="mb-4 rounded-xl shadow-sm bg-[#FFF7E6] border-[#F5E1B8]">
          <div class="flex items-start gap-3">
            <i class="fa fa-clock text-[#E08A00] text-xl mt-0.5"></i>
            <div class="text-sm text-gray-700">
              <p class="font-medium mb-1">信息修改审批中</p>
              <p class="text-gray-600">管理员通过后，这里的信息会更新为新内容。</p>
            </div>
          </div>
        </t-card>

        <!-- 编辑按钮（有变更在审时不给：同一 openid 同时只能有一条待审申请） -->
        <t-button
          v-if="employeeInfo.status !== '待审批' && !hasPendingApproval"
          theme="primary"
          size="large"
          block
          @click="handleEdit"
        >
          <i class="fa fa-edit mr-2"></i>编辑信息
        </t-button>

        <!-- 返回：已登记员工是从「我的工单」的「我的信息」进来的（2026-12-17），给一条回路；
             回去再进来 = 重新拉档案（审批结果在这条路上刷新）。 -->
        <t-button
          theme="default"
          variant="outline"
          size="large"
          block
          class="mt-3"
          @click="goMyTickets"
        >
          <i class="fa fa-arrow-left mr-2"></i>返回我的工单
        </t-button>
      </div>

      <!-- 待审批（2026-11-24）：employee_info 在审批通过前没有行，若只按它判态，刷新后
           会退回空白注册表单 ⇒ 员工以为没提交成功而重复提交（服务端 409 才兜住）。
           申请明细在审批队列里、访客面无读口 ⇒ 这里只表态「已提交，审批中」。 -->
      <div v-else-if="hasPendingApproval">
        <t-card class="mb-4 rounded-xl shadow-sm bg-[#FFF7E6] border-[#F5E1B8]">
          <div class="flex items-start gap-3">
            <i class="fa fa-clock text-[#E08A00] text-xl mt-0.5"></i>
            <div class="text-sm text-gray-700">
              <p class="font-medium mb-1">注册申请审批中</p>
              <p class="text-gray-600">您的注册信息已提交，管理员将在 1-3 个工作日内完成审批。审批通过后即可正常使用系统功能。</p>
            </div>
          </div>
        </t-card>

        <t-button theme="default" variant="outline" size="large" block @click="handleRefresh">
          <i class="fa fa-refresh mr-2"></i>刷新审批状态
        </t-button>
      </div>

      <!-- 注册/编辑表单 -->
      <div v-else>
        <!-- 表单标题 -->
        <t-card class="mb-4 rounded-xl shadow-sm bg-[#EEF1FF]">
          <div class="flex items-center gap-3">
            <i class="fa fa-info-circle text-[#4D6BFE] text-xl"></i>
            <div class="text-sm text-gray-700">
              <p class="font-medium">{{ isEditing ? '编辑员工信息' : '注册成为门店员工' }}</p>
              <p class="text-gray-600">{{ isEditing ? '修改后需要重新提交审批' : '提交后需要等待管理员审批' }}</p>
            </div>
          </div>
        </t-card>

        <!-- 员工姓名 -->
        <t-card class="mb-4 rounded-xl shadow-sm">
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              <span class="text-red-500">*</span>员工姓名
            </label>
            <t-input
              v-model="formData.employee_name"
              placeholder="请输入员工姓名"
              clearable
              size="large"
              class="w-full"
            />
          </div>
        </t-card>

        <!-- 联系电话 -->
        <t-card class="mb-4 rounded-xl shadow-sm">
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              <span class="text-red-500">*</span>联系电话
            </label>
            <t-input
              v-model="formData.employee_phonenumber"
              placeholder="请输入联系电话"
              clearable
              size="large"
              class="w-full"
              maxlength="11"
            />
          </div>
        </t-card>

        <!-- 所属门店 -->
        <t-card class="mb-4 rounded-xl shadow-sm">
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              <span class="text-red-500">*</span>所属门店（可多选）
            </label>
            <t-select
              v-model="formData.store_info"
              placeholder="请输入完整门店名称或编号"
              filterable
              clearable
              multiple
              size="large"
              :loading="loading"
              :reserve-keyword="true"
              class="w-full"
              @search="handleStoreSearch"
            >
              <t-option
                v-for="store in storeList"
                :key="store.id"
                :value="store.id"
                :label="store.store_name"
              >
                <div class="flex items-center justify-between min-w-0 gap-2">
                  <span class="font-medium truncate">{{ store.store_name }}</span>
                  <span class="text-xs text-gray-400 shrink-0">{{ store.store_number }}</span>
                </div>
              </t-option>
            </t-select>
            <p class="text-xs text-gray-400 mt-2">
              <i class="fa fa-info-circle mr-1"></i>可选择多个门店
            </p>
          </div>
        </t-card>

        <!-- 提交按钮 -->
        <t-button
          theme="primary"
          size="large"
          :loading="submitting"
          :disabled="submitting"
          block
          @click="handleSubmit"
        >
          <i class="fa fa-paper-plane mr-2"></i>{{ isEditing ? '提交修改' : '提交注册' }}
        </t-button>

        <!-- 取消按钮（仅编辑模式显示） -->
        <t-button
          v-if="isEditing"
          theme="default"
          size="large"
          variant="outline"
          class="mt-3"
          block
          @click="handleCancel"
        >
          <i class="fa fa-times mr-2"></i>取消编辑
        </t-button>
      </div>
    </div>

    <!-- 底部安全区域 -->
    <div class="safe-area-inset-bottom" />
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Message } from '@wujibase/wuji'
import { useStoreEmployeeApproval } from '@/composables/useStoreEmployeeApproval'
import dayjs from 'dayjs'

// 常量
const STORE_SEARCH_DEBOUNCE_MS = 300

// 防抖定时器
let storeSearchTimer: ReturnType<typeof setTimeout> | null = null

defineWujiPageMeta({
  title: '门店员工信息',
  description: '门店员工信息注册和编辑页面',
  metaKeywords: '门店,员工,注册,审批',
})

const route = useRoute()
const router = useRouter()

// 使用 composable
const composable = useStoreEmployeeApproval()

const pageLoading = composable.pageLoading
const loading = composable.loading
const employeeInfo = composable.employeeInfo
const hasPendingApproval = composable.hasPendingApproval
const identity = composable.identity
const storeList = composable.storeList
const formData = composable.formData
const loadStores = composable.loadStores
const loadSelectedStores = composable.loadSelectedStores
const loadEmployeeInfo = composable.loadEmployeeInfo
const submitApproval = composable.submitApproval
const disputeMyIdentity = composable.disputeMyIdentity

const isEditing = ref(false)
const submitting = ref(false)

/**
 * 获取多个门店名称
 */
const getStoreNames = (storeInfo: string): string[] => {
  if (!storeInfo) return []

  const storeIds = storeInfo.split(',').filter(id => id.trim())

  return storeIds.map(storeId => {
    const store = storeList.value.find((s: any) => s.id === storeId.trim())
    return store?.store_name || storeId
  })
}

/**
 * 获取审批状态主题
 */
const getApprovalStatusColor = (status: string): string => {
  // DESIGN 语义色：警告 #E08A00 / 成功 #0FA958 / 错误 #E5484D / 弱 #C9CDD4
  const map: Record<string, string> = { 待审批: '#E08A00', 通过: '#0FA958', 驳回: '#E5484D' }
  return map[status] || '#C9CDD4'
}

/**
 * 获取审批状态文本
 */
const getApprovalStatusText = (status: string): string => {
  const textMap: Record<string, string> = {
    待审批: '待审批',
    通过: '已通过',
    驳回: '已驳回',
  }
  return textMap[status] || status
}

/**
 * 格式化时间
 */
const formatTime = (time: string): string => {
  if (!time) return '-'
  return dayjs(time).format('YYYY-MM-DD HH:mm')
}

/**
 * 门店搜索（防抖处理）
 */
const handleStoreSearch = (searchText: string): void => {
  if (storeSearchTimer) {
    clearTimeout(storeSearchTimer)
  }

  if (!searchText || searchText.trim().length === 0) {
    storeList.value = []
    return
  }

  storeSearchTimer = setTimeout(() => {
    loadStores(searchText)
  }, STORE_SEARCH_DEBOUNCE_MS)
}

/**
 * 进入编辑模式
 */
const handleEdit = (): void => {
  if (!employeeInfo.value) return

  isEditing.value = true

  const storeInfoArray = employeeInfo.value.store_info
    ? employeeInfo.value.store_info.split(',').map((id: string) => id.trim()).filter((id: string) => id)
    : []

  formData.value = {
    employee_name: employeeInfo.value.employee_name,
    employee_phonenumber: employeeInfo.value.employee_phonenumber,
    store_info: storeInfoArray,
  }
}

/**
 * 取消编辑
 */
const handleCancel = (): void => {
  isEditing.value = false
  formData.value = {
    employee_name: '',
    employee_phonenumber: '',
    store_info: '',
  }
}

/**
 * 提交表单
 */
const handleSubmit = async (): Promise<void> => {
  const data = formData.value

  // 验证必填项
  if (!data.employee_name?.trim()) {
    Message.warning('请输入员工姓名')
    return
  }

  if (!data.employee_phonenumber?.trim()) {
    Message.warning('请输入联系电话')
    return
  }

  // 验证手机号格式
  const phoneReg = /^1[3-9]\d{9}$/
  if (!phoneReg.test(data.employee_phonenumber)) {
    Message.warning('请输入正确的手机号码')
    return
  }

  // 验证门店选择
  if (!data.store_info || (Array.isArray(data.store_info) && data.store_info.length === 0)) {
    Message.warning('请选择所属门店')
    return
  }

  submitting.value = true

  try {
    const approveType = isEditing.value ? '变更' : '注册'

    const success = await submitApproval(approveType)

    if (success) {
      Message.success({
        content: isEditing.value ? '信息修改已提交，等待审批' : '注册已提交，等待审批',
        duration: 2000,
        onClose: () => {
          loadEmployeeInfo()
          isEditing.value = false
        },
      })
    }
  } catch (error: any) {
    console.error('提交失败:', error)
    Message.error(error?.message || '提交失败，请稍后重试')
  } finally {
    submitting.value = false
  }
}

/** 回「我的工单」（已登记员工是从那里的「我的信息」进来的）。 */
const goMyTickets = (): void => {
  router.push({ name: 'myTickets' })
}

/**
 * 刷新审批状态：审批通过后 employee_info 才有行，重载即从「审批中」切到员工信息卡。
 */
const handleRefresh = async (): Promise<void> => {
  pageLoading.value = true
  await loadEmployeeInfo()
  pageLoading.value = false
}

/**
 * 「这不是我」（账户统一 Task 9）：提交绑定异议，成功后刷新页面状态——
 * identity 重载后 bound 变 false，绑定行随之消失（异议结果由管理员在后台核实处理）。
 */
const handleDispute = async (): Promise<void> => {
  if (await disputeMyIdentity()) {
    Message.success('已提交异议，管理员将尽快核实')
    await loadEmployeeInfo()
  }
}

/**
 * 初始化页面：身份由 session 给（宿主已保证访客已登录），页面不再自持 openid。
 */
onMounted(async () => {
  pageLoading.value = true

  await loadEmployeeInfo()

  if (!employeeInfo.value) {
    isEditing.value = false
  } else if (employeeInfo.value.store_info) {
    // 已登记 ⇒ 门店 id 串换数组，交给「已选门店」那条批量取回（域侧 `/guest/stores?ids=` 一次请求）
    await loadSelectedStores(
      String(employeeInfo.value.store_info)
        .split(',')
        .map((id: string) => id.trim())
        .filter((id: string) => id),
    )
  }

  pageLoading.value = false
})
</script>

<style scoped>
/* 底部安全区域适配 */
.safe-area-inset-bottom {
  height: calc(env(safe-area-inset-bottom));
}
</style>
