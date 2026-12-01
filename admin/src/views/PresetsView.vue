<!-- 预设管理（ADR-0038）：公开预设的审核与下架。
     预设不可编辑（改 = 删 + 重发），所以这里只有「下架 / 恢复」两个动作；
     名称与描述在提交时已做过内容安全检测，这里是人工兜底。
     举报数只高亮提示，不自动下架（自动策略留给以后）。 -->

<script setup>
import { onMounted, ref } from 'vue'
import { admin } from '../api.js'

const page = ref(1)
const size = ref(20)
const total = ref(0)
const items = ref([])
const error = ref('')
const loading = ref(false)
const busyId = ref(null)

const status = ref('')
const scope = ref('')
const keyword = ref('')

const SCOPES = [
  { key: '', label: '全部级别' },
  { key: 'device', label: '整机' },
  { key: 'pin', label: '引脚' },
  { key: 'group', label: '灯组' },
  { key: 'step', label: '阶段' },
  { key: 'effect', label: '灯效' },
]

const SCOPE_LABELS = { device: '整机', pin: '引脚', group: '灯组', step: '阶段', effect: '灯效' }

const fmt = (ts) => (ts ? new Date(ts * 1000).toLocaleString('zh-CN') : '—')

// 载荷摘要：后台只给"规模"，不渲染整份 JSON（一个整机预设几百行）。
function summary(p) {
  const d = (p && p.payload) || {}
  switch (p && p.scope) {
    case 'device': {
      const pins = Array.isArray(d.pins) ? d.pins : []
      const groups = pins.reduce((n, e) => n + (Array.isArray(e.groups) ? e.groups.length : 0), 0)
      return `${pins.length} 引脚 · ${groups} 灯组`
    }
    case 'pin': {
      const groups = Array.isArray(d.groups) ? d.groups : []
      const steps = groups.reduce((n, g) => n + (Array.isArray(g.steps) ? g.steps.length : 0), 0)
      return `${groups.length} 灯组 · ${steps} 阶段`
    }
    case 'group': {
      const steps = Array.isArray(d.steps) ? d.steps.length : 0
      return `${steps} 阶段`
    }
    case 'step':
      return `${d.duration || 0}s · ${(d.layers || []).length} 图层`
    case 'effect':
      return `灯效 #${d.effect || '?'}`
    default:
      return '—'
  }
}

// 整机预设的 JSON 很长：只在弹窗里看，不铺在表格里。
const detail = ref(null)

async function load() {
  loading.value = true
  error.value = ''
  try {
    const r = await admin.presets({
      page: page.value,
      size: size.value,
      status: status.value || undefined,
      scope: scope.value || undefined,
      keyword: keyword.value || undefined,
    })
    items.value = r.items
    total.value = r.total
  } catch (err) {
    error.value = err.message || String(err)
  } finally {
    loading.value = false
  }
}

function applyFilters() {
  page.value = 1
  load()
}

async function toggleStatus(p) {
  if (busyId.value) return
  const action = p.status === 'public' ? 'remove' : 'restore'
  if (action === 'remove' && !window.confirm(`下架「${p.name}」？下架后小程序广场里不再可见。`)) return
  busyId.value = p.id
  error.value = ''
  try {
    await admin.setPresetStatus(p.id, action)
    await load()
  } catch (err) {
    error.value = err.message || String(err)
  } finally {
    busyId.value = null
  }
}

const pageCount = () => Math.max(1, Math.ceil(total.value / size.value))

onMounted(load)
</script>

<template>
  <div>
    <div v-if="error" class="alert">{{ error }}</div>

    <div class="toolbar">
      <select v-model="status" class="input" @change="applyFilters">
        <option value="">全部状态</option>
        <option value="public">公开</option>
        <option value="removed">已下架</option>
      </select>
      <select v-model="scope" class="input" @change="applyFilters">
        <option v-for="s in SCOPES" :key="s.key" :value="s.key">{{ s.label }}</option>
      </select>
      <input
        v-model="keyword"
        class="input"
        placeholder="搜索名称/描述/作者"
        @keyup.enter="applyFilters"
      />
      <button class="btn" @click="applyFilters">筛选</button>
      <button class="btn" :disabled="loading" @click="load">刷新</button>
      <span v-if="loading" class="muted">加载中…</span>
    </div>

    <div class="card table-wrap">
      <table>
        <thead>
          <tr>
            <th>名称</th>
            <th>级别</th>
            <th>规模</th>
            <th>作者</th>
            <th>应用 / 举报</th>
            <th>状态</th>
            <th>提交时间</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in items" :key="p.id">
            <td>
              {{ p.name }}
              <div v-if="p.description" class="muted">{{ p.description }}</div>
            </td>
            <td>{{ SCOPE_LABELS[p.scope] || p.scope }}</td>
            <td class="muted">{{ summary(p) }}</td>
            <td class="mono">{{ p.authorName || '用户#' + p.authorId }}</td>
            <td>
              {{ p.applyCount }}
              <span :class="{ warn: p.reportCount > 0 }"> / {{ p.reportCount }}</span>
            </td>
            <td>
              <span :class="p.status === 'public' ? 'ok' : 'muted'">
                {{ p.status === 'public' ? '公开' : '已下架' }}
              </span>
            </td>
            <td class="muted">{{ fmt(p.createdAt) }}</td>
            <td>
              <button class="btn btn--sm" @click="detail = p">查看</button>
              <button
                class="btn btn--sm"
                :disabled="busyId === p.id"
                @click="toggleStatus(p)"
              >
                {{ p.status === 'public' ? '下架' : '恢复' }}
              </button>
            </td>
          </tr>
          <tr v-if="!items.length">
            <td colspan="8" class="empty">{{ loading ? '加载中…' : '暂无预设' }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="pager">
      <span>共 {{ total }} 条 · 第 {{ page }} / {{ pageCount() }} 页</span>
      <button class="btn btn--sm" :disabled="page <= 1 || loading" @click="page--, load()">上一页</button>
      <button class="btn btn--sm" :disabled="page >= pageCount() || loading" @click="page++, load()">
        下一页
      </button>
    </div>

    <!-- 载荷详情：整机预设几百行，只在需要核对时展开 -->
    <div v-if="detail" class="modal-mask" @click.self="detail = null">
      <div class="card modal">
        <div class="modal__head">
          <h3>{{ detail.name }}</h3>
          <button class="btn btn--sm" @click="detail = null">关闭</button>
        </div>
        <p class="muted">
          {{ SCOPE_LABELS[detail.scope] }} · 结构版本 {{ detail.schemaVersion }} · 作者
          {{ detail.authorName || '用户#' + detail.authorId }}
        </p>
        <p v-if="detail.description" class="muted">{{ detail.description }}</p>
        <pre class="mono json">{{ JSON.stringify(detail.payload, null, 2) }}</pre>
      </div>
    </div>
  </div>
</template>
