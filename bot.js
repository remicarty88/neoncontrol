require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const db = require('./config/firebase');
const { ref, set, push, get, update, remove } = require('firebase/database');
const ExcelJS = require('exceljs');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

// iiko configuration: both Transport API and Server API
const IIKO_API_KEY = process.env.IIKO_API_KEY;
const IIKO_BASE_URL = 'https://api-ru.iiko.services';
const IIKO_SERVER_URL = process.env.IIKO_SERVER_URL || 'https://neon-takshkent.iiko.it/resto';
const IIKO_API_USER = process.env.IIKO_API_USER || 'Angel';
const IIKO_API_PASS = process.env.IIKO_API_PASS || '55555';
const crypto = require('crypto');

const bot = new Telegraf(process.env.BOT_TOKEN);
const MAIN_ADMIN_ID = parseInt(process.env.MAIN_ADMIN_ID);
const PREDEFINED_POSITIONS = ['Кассир', 'Официант', 'Бармен'];

const userStates = {};
const reminderTimers = {};

// Start 2-minute reminder timer for tasks
const startReminderTimer = (taskId, userId, taskTitle) => {
  if (reminderTimers[taskId]) {
    clearInterval(reminderTimers[taskId]);
  }
  
  const checkAndRemind = async () => {
    try {
      const taskSnapshot = await get(ref(db, `tasks/${taskId}`));
      if (!taskSnapshot.exists()) {
        clearInterval(reminderTimers[taskId]);
        delete reminderTimers[taskId];
        return;
      }
      
      const task = taskSnapshot.val();
      
      // Stop reminding if task is completed or declined
      if (task.status === 'completed' || task.status === 'cancelled' || task.status === 'declined') {
        clearInterval(reminderTimers[taskId]);
        delete reminderTimers[taskId];
        return;
      }
      
      // Send reminder every 2 minutes
      if (task.status === 'in_progress') {
        try {
          await bot.telegram.sendMessage(
            userId,
            `⏰ Напоминание! Вы не закрыли задачу:\n\n🏷️ ${taskTitle}\n\nПожалуйста, отправьте фото отчет или откажитесь от задачи.`,
            Markup.inlineKeyboard([
              [Markup.button.callback('📸 Отправить фото отчет', `user_complete_task_${taskId}`)],
              [Markup.button.callback('❌ Отказаться', `user_decline_task_${taskId}`)]
            ])
          );
        } catch (e) {
          console.error('Failed to send reminder:', e.message);
        }
      }
    } catch (error) {
      console.error('Error in reminder timer:', error);
    }
  };
  
  // Send first reminder after 2 minutes, then every 2 minutes
  reminderTimers[taskId] = setInterval(checkAndRemind, 2 * 60 * 1000);
  
  // Also check deadline approaching
  if (taskTitle && userId) {
    checkDeadlineApproaching(taskId, userId, taskTitle);
  }
};

// Check if deadline is approaching and send notification
const checkDeadlineApproaching = async (taskId, userId, taskTitle) => {
  try {
    const taskSnapshot = await get(ref(db, `tasks/${taskId}`));
    if (!taskSnapshot.exists()) return;
    
    const task = taskSnapshot.val();
    if (!task.deadline) return;
    
    const deadline = new Date(task.deadline);
    const now = new Date();
    const timeUntilDeadline = deadline - now;
    
    // Send notification when 15 minutes remaining
    if (timeUntilDeadline > 0 && timeUntilDeadline <= 15 * 60 * 1000) {
      setTimeout(async () => {
        try {
          const updatedTaskSnapshot = await get(ref(db, `tasks/${taskId}`));
          if (!updatedTaskSnapshot.exists()) return;
          const updatedTask = updatedTaskSnapshot.val();
          
          if (updatedTask.status === 'in_progress') {
            await bot.telegram.sendMessage(
              userId,
              `⚠️ Внимание! До дедлайна осталось 15 минут!\n\n🏷️ ${taskTitle}\n⏰ Дедлайн: ${deadline.toLocaleString('ru-RU')}\n\nПожалуйста, завершите задачу вовремя.`
            );
          }
        } catch (e) {
          console.error('Failed to send deadline warning:', e.message);
        }
      }, timeUntilDeadline);
    }
  } catch (error) {
    console.error('Error checking deadline:', error);
  }
};

// iiko Transport API functions (for delivery orders)
const getIikoAccessToken = async () => {
  try {
    const response = await axios.post(`${IIKO_BASE_URL}/api/1/access_token`, {
      apiLogin: IIKO_API_KEY
    });
    return response.data.token;
  } catch (error) {
    console.error('Error getting iiko access token:', error.response?.data || error.message);
    throw error;
  }
};

const getIikoOrganizations = async (token) => {
  try {
    const response = await axios.post(`${IIKO_BASE_URL}/api/1/organizations`, {
      organizationIds: [],
      returnAdditionalInfo: true
    }, {
      headers: { Authorization: `Bearer ${token}` }
    });
    return response.data.organizations;
  } catch (error) {
    console.error('Error getting iiko organizations:', error.response?.data || error.message);
    throw error;
  }
};

const getIikoCouriers = async (token, organizationIds) => {
  try {
    const response = await axios.post(`${IIKO_BASE_URL}/api/1/employees/couriers`, {
      organizationIds
    }, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const allEmployees = [];
    if (response.data.employees) {
      response.data.employees.forEach(org => {
        if (org.items) {
          allEmployees.push(...org.items);
        }
      });
    }
    return allEmployees;
  } catch (error) {
    console.error('Error getting iiko couriers:', error.response?.data || error.message);
    throw error;
  }
};

// Get ALL orders (delivery) from iiko Transport API
const getIikoTransportOrders = async (token, organizationIds, startDate, endDate) => {
  try {
    const response = await axios.post(
      `${IIKO_BASE_URL}/api/1/deliveries/by_delivery_date_and_source_key_and_filter`,
      {
        organizationIds,
        deliveryDateFrom: startDate.toISOString().split('.')[0],
        deliveryDateTo: endDate.toISOString().split('.')[0],
        orderServiceType: null, // Get ALL order types
        statuses: null
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        }
      }
    );

    const orders = [];
    if (response.data.ordersByOrganizations) {
      response.data.ordersByOrganizations.forEach(org => {
        if (org.orders) {
          orders.push(...org.orders);
        }
      });
    }

    return orders;
  } catch (error) {
    console.error('Error getting iiko transport orders:', error.response?.data || error.message);
    throw error;
  }
};

// iiko Server API functions (for restaurant orders)
const getIikoSessionKey = async () => {
  try {
    // Calculate SHA1 hash of the password as required by iiko Server API
    const passHash = crypto.createHash('sha1').update(IIKO_API_PASS).digest('hex');
    const response = await axios.post(`${IIKO_SERVER_URL}/api/auth`, null, {
      params: {
        login: IIKO_API_USER,
        pass: passHash
      }
    });
    return response.data;
  } catch (error) {
    console.error('Error getting iiko session key:', error.response?.data || error.message);
    throw error;
  }
};

const getIikoServerOrders = async (sessionKey, startDate, endDate) => {
  try {
    const from = startDate.toISOString().split('T')[0];
    const to = endDate.toISOString().split('T')[0];
    
    // Try to get OLAP sales report
    const response = await axios.post(
      `${IIKO_SERVER_URL}/api/v2/reports/olap`,
      {
        reportType: 'SALES',
        groupByRowFields: ['OrderWaiter.Name', 'OrderNum', 'DishName', 'DishGroup', 'OpenDate.Typed'],
        groupByColFields: [],
        aggregateFields: ['DishDiscountSumInt', 'DishAmountInt'],
        filters: {
          "OpenDate.Typed": {
            filterType: "DateRange",
            periodType: "CUSTOM",
            from: from,
            to: to
          }
        },
        buildSummary: false
      },
      {
        params: {
          key: sessionKey
        }
      }
    );
    
    const orders = [];
    if (response.data.data) {
      response.data.data.forEach((row, index) => {
        orders.push({
          id: `order_${index}`,
          sum: row.DishDiscountSumInt,
          operator: { id: row['OrderWaiter.Name'], name: row['OrderWaiter.Name'] },
          deliveryDate: row['OpenDate.Typed'],
          items: [{
            productName: row.DishName,
            amount: row.DishAmountInt,
            price: row.DishDiscountSumInt,
            group: row.DishGroup
          }]
        });
      });
    }
    return orders;
  } catch (error) {
    console.error('Error getting iiko server orders:', error.response?.data || error.message);
    throw error;
  }
};

const getAllIikoEmployees = async () => {
  try {
    console.log('🔍 getAllIikoEmployees starting...');
    // Try Transport API first (this works!)
    const token = await getIikoAccessToken();
    console.log('✅ Token received');
    const organizations = await getIikoOrganizations(token);
    console.log('✅ Organizations received:', JSON.stringify(organizations, null, 2));
    const organizationIds = organizations.map(o => o.id);
    const couriersData = await getIikoCouriers(token, organizationIds);
    console.log('✅ Couriers data received:', JSON.stringify(couriersData, null, 2));
    
    // Parse data from Transport API structure: it's already an array of employees!
    const allEmployees = [];
    if (couriersData && couriersData.length > 0) {
      couriersData.forEach(emp => {
        if (!emp.isDeleted) {
          const empName = emp.displayName || [emp.firstName, emp.middleName, emp.lastName].filter(Boolean).join(' ');
          console.log(`✅ Adding active employee: ${empName}`);
          allEmployees.push({
            id: emp.id,
            name: empName,
            ...emp
          });
        } else {
          console.log(`❌ Skipping deleted employee: ${emp.displayName}`);
        }
      });
    }
    console.log(`✅ getAllIikoEmployees done, returning ${allEmployees.length} employees`);
    return allEmployees;
  } catch (error) {
    console.error('❌ Error getting all iiko employees:', error.response?.data || error.message);
    throw error;
  }
};

// Get ALL orders (try both Server and Transport APIs)
const getIikoDeliveriesForDateRange = async (token, organizationIds, startDate, endDate) => {
  try {
    // First try iiko Server API (for restaurant orders)
    console.log('Trying iiko Server API...');
    const sessionKey = await getIikoSessionKey();
    const serverOrders = await getIikoServerOrders(sessionKey, startDate, endDate);
    if (serverOrders.length > 0) {
      console.log('Got', serverOrders.length, 'orders from iiko Server API');
      return serverOrders;
    }
  } catch (error) {
    console.error('iiko Server API failed:', error.message);
  }
  
  // Fall back to iiko Transport API (for delivery orders)
  console.log('Falling back to iiko Transport API...');
  return getIikoTransportOrders(token, organizationIds, startDate, endDate);
};

// Calculate sales per employee (with average check and order count)
const calculateEmployeeStats = (orders) => {
  const stats = {};
  orders.forEach(order => {
    if (order.operator?.id) {
      if (!stats[order.operator.id]) {
        stats[order.operator.id] = { totalSales: 0, orderCount: 0 };
      }
      stats[order.operator.id].totalSales += order.sum;
      stats[order.operator.id].orderCount += 1;
    }
    if (order.courierInfo?.id) {
      if (!stats[order.courierInfo.id]) {
        stats[order.courierInfo.id] = { totalSales: 0, orderCount: 0 };
      }
      stats[order.courierInfo.id].totalSales += order.sum;
      stats[order.courierInfo.id].orderCount += 1;
    }
  });
  // Add average check
  Object.keys(stats).forEach(id => {
    const empStats = stats[id];
    empStats.averageCheck = empStats.orderCount > 0 ? empStats.totalSales / empStats.orderCount : 0;
  });
  return stats;
};

// Calculate set sales per employee
const calculateSetStats = (orders) => {
  const setStats = {};
  orders.forEach(order => {
    // Check operator (waiter/cashier)
    if (order.operator?.id) {
      if (!setStats[order.operator.id]) {
        setStats[order.operator.id] = {};
      }
      // Check order items
      if (order.items) {
        order.items.forEach(item => {
          // Check if item is a set (by group name or product name)
          const isSet = 
            (item.group && item.group.toLowerCase().includes('сет')) ||
            (item.productName && item.productName.toLowerCase().includes('сет')) ||
            (item.name && item.name.toLowerCase().includes('сет'));
          
          if (isSet) {
            const itemName = item.productName || item.name || 'Без названия';
            if (!setStats[order.operator.id][itemName]) {
              setStats[order.operator.id][itemName] = 0;
            }
            setStats[order.operator.id][itemName] += item.amount || 1;
          }
        });
      }
    }
  });
  return setStats;
};

// Helper function to filter orders by today's date
const filterOrdersByToday = (orders) => {
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todayEnd = new Date();
  todayEnd.setHours(23, 59, 59, 999);
  
  return orders.filter(order => {
    // Check different date fields that iiko might use
    const orderDate = order.deliveryDate || order.creationDate || order.creationDateIso || order.date;
    if (!orderDate) return false;
    const orderDateObj = new Date(orderDate);
    return orderDateObj >= todayStart && orderDateObj <= todayEnd;
  });
};

// Get iiko data helper
const getIikoData = async () => {
  let orders = [];
  let employees = [];
  let token = null;
  let organizations = [];
  let organizationIds = [];
  const todayEnd = new Date();
  todayEnd.setHours(23, 59, 59, 999);
  const threeMonthsAgo = new Date(todayEnd);
  threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
  
  try {
    // First try iiko Server API (for restaurant orders)
    console.log('Trying iiko Server API for data...');
    const sessionKey = await getIikoSessionKey();
    orders = await getIikoServerOrders(sessionKey, threeMonthsAgo, todayEnd);
    employees = await getIikoServerEmployees(sessionKey);
    token = sessionKey;
    organizations = [{ id: '1', name: 'Neon' }];
    organizationIds = ['1'];
    console.log('📊 Загружено заказов из iiko Server:', orders.length);
  } catch (serverError) {
    console.error('iiko Server API failed, falling back to Transport API:', serverError.message);
    // Fall back to iiko Transport API
    token = await getIikoAccessToken();
    organizations = await getIikoOrganizations(token);
    organizationIds = organizations.map(o => o.id);
    orders = await getIikoTransportOrders(token, organizationIds, threeMonthsAgo, todayEnd);
    employees = await getIikoCouriers(token, organizationIds);
    console.log('📊 Загружено заказов из iiko Transport:', orders.length);
  }
  
  console.log('📊 Даты от:', threeMonthsAgo.toISOString(), 'до:', todayEnd.toISOString());
  if (orders.length > 0) {
    console.log('📊 Все заказы:', JSON.stringify(orders, null, 2));
  } else {
    console.log('⚠️ НИ ОДНОГО ЗАКАЗА НЕ ЗАГРУЖЕНО!');
  }
  return { token, organizations, orders, employees, organizationIds };
};

// Helper to show employee selection with pagination
const showEmployeeSelectionPage = async (ctx, userId, page) => {
  const state = userStates[userId];
  const { employees, targetUserId, userData } = state;
  
  console.log('🔍 showEmployeeSelectionPage called with page:', page);
  console.log('👥 Total employees in state:', employees.length);
  
  const perPage = 20;
  const totalPages = Math.ceil(employees.length / perPage);
  const start = page * perPage;
  const end = start + perPage;
  const pageEmployees = employees.slice(start, end);
  
  console.log('📄 Page info:', { totalPages, start, end, pageEmployeesCount: pageEmployees.length });
  
  const keyboard = [];
  
  // Add employee buttons for this page (use index instead of name to keep callback_data short)
  pageEmployees.forEach((emp, index) => {
    const globalIndex = start + index;
    keyboard.push([Markup.button.callback(emp.name, `link_iiko_idx_${globalIndex}`)]);
  });
  
  // Add pagination buttons if needed
  const paginationRow = [];
  if (page > 0) {
    paginationRow.push(Markup.button.callback('⬅️ Назад', `employee_page_${page - 1}`));
  }
  if (page < totalPages - 1) {
    paginationRow.push(Markup.button.callback('➡️ Далее', `employee_page_${page + 1}`));
  }
  if (paginationRow.length > 0) {
    keyboard.push(paginationRow);
  }
  
  // Add "Skip linking" button
  keyboard.push([Markup.button.callback('➡️ Пропустить (не связывать)', `link_iiko_skip`)]);
  
  console.log('⌨️ Total keyboard rows:', keyboard.length);
  
  await ctx.editMessageText(
    `👤 Выберите сотрудника из iiko для связывания с ${userData.name} ${userData.surname} (@${userData.username || 'Нет'})\n\n📄 Страница ${page + 1}/${totalPages} (${start + 1}-${Math.min(end, employees.length)} из ${employees.length}):`,
    Markup.inlineKeyboard(keyboard)
  );
};

// Helper function to get iiko server data with proper error handling
const getIikoServerOlapData = async (groupByFields, startDate, endDate) => {
  const sessionKey = await getIikoSessionKey();
  
  // If start and end are same day, adjust end date to next day to avoid 409 conflict
  let from = startDate;
  let to = endDate;
  
  if (from === to) {
    const dateObj = new Date(startDate);
    dateObj.setDate(dateObj.getDate() + 1);
    to = dateObj.toISOString().split('T')[0];
  }
  
  // Always include 'Conception' in groupBy to apply filter
  const groupByWithConception = [...new Set([...groupByFields, 'Conception'])];
  
  const olapResponse = await axios.post(
    `${IIKO_SERVER_URL}/api/v2/reports/olap`,
    {
      reportType: 'SALES',
      groupByRowFields: groupByWithConception,
      groupByColFields: [],
      aggregateFields: ['DishDiscountSumInt', 'DishAmountInt'],
      filters: {
        "OpenDate.Typed": {
          filterType: "DateRange",
          periodType: "CUSTOM",
          from: from,
          to: to
        }
      },
      buildSummary: false
    },
    {
      params: { key: sessionKey }
    }
  );
  
  // Filter out "Неон 4" / "Neon 4" / "Неон-4" / "Neon-4"
  const data = olapResponse.data.data || [];
  return data.filter(row => {
    const conception = row['Conception'] || '';
    const conceptionLower = conception.toLowerCase();
    return !(conceptionLower.includes('неон') && conceptionLower.includes('4') || 
             conceptionLower.includes('neon') && conceptionLower.includes('4'));
  });
};

// Helper to format Uzbek sums
const formatUZS = (sum) => {
  return sum.toLocaleString('ru-RU') + ' сум';
};

// Show today's sales using iiko Server API - ALL products
const showTodaySales = async (ctx, conceptionFilter = null) => {
  try {
    await ctx.reply('⏳ Загружаю продажи за сегодня...');
    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];

    const data = await getIikoServerOlapData(['OrderWaiter.Name', 'Conception', 'OrderNum'], todayStr, todayStr);

    if (data.length === 0) {
      await ctx.reply('💰 Продаж за сегодня ещё нет');
      return;
    }

    // Collect all conceptions (exclude Neon 4)
    const allConceptions = new Set();
    data.forEach(row => {
      const conception = row['Conception'] || 'Не указано';
      if (!(conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) &&
          !(conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
        allConceptions.add(conception);
      }
    });

    // Calculate sales per employee per conception
    const employeeStats = {};
    data.forEach(row => {
      const waiterName = row['OrderWaiter.Name'] || 'Не указан';
      const conception = row['Conception'] || 'Не указано';
      const sum = row['DishDiscountSumInt'] || 0;
      const orderNum = row['OrderNum'] || Math.random();

      // Always exclude Neon 4
      if ((conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) ||
          (conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
        return;
      }

      if (conceptionFilter && conception !== conceptionFilter) {
        return;
      }

      if (!employeeStats[waiterName]) {
        employeeStats[waiterName] = { total: 0, conceptions: {}, orders: new Set() };
      }
      employeeStats[waiterName].total += sum;
      employeeStats[waiterName].orders.add(orderNum);
      if (!employeeStats[waiterName].conceptions[conception]) {
        employeeStats[waiterName].conceptions[conception] = 0;
      }
      employeeStats[waiterName].conceptions[conception] += sum;
    });

    // Sort by total sales descending
    const sortedEmployees = Object.entries(employeeStats).sort((a, b) => b[1].total - a[1].total);

    let message = `╔════════════════════════════════════╗
║       💰 ПРОДАЖИ ЗА СЕГОДНЯ       ║
╠════════════════════════════════════╣
║  📅 ${today.toLocaleDateString('ru-RU')}
╠════════════════════════════════════╣`;

    sortedEmployees.forEach(([name, stats], index) => {
      const orderCount = stats.orders.size;
      const avgCheck = orderCount > 0 ? stats.total / orderCount : 0;
      message += `\n║  ${index + 1}. 👤 ${name}`;
      message += `\n║  ├─ 💰 Итого: ${formatUZS(stats.total)}`;
      message += `\n║  ├─ 🧾 Чеков: ${orderCount}`;
      message += `\n║  └─ 📊 Средний: ${formatUZS(Math.round(avgCheck))}`;
      
      Object.entries(stats.conceptions).forEach(([conc, sum]) => {
        message += `\n║      • ${conc}: ${formatUZS(sum)}`;
      });
    });
    
    message += `\n╚════════════════════════════════════╝`;

    // Create filter buttons
    const keyboard = [];
    const conceptionButtons = Array.from(allConceptions).map(conc => 
      Markup.button.callback(conc, `sales_filter_${conc}`)
    );
    while (conceptionButtons.length > 0) {
      keyboard.push(conceptionButtons.splice(0, 2));
    }
    keyboard.push([Markup.button.callback('📊 Все концепции', 'sales_filter_all')]);
    keyboard.push([Markup.button.callback('📥 Экспорт в Excel', `sales_export_${todayStr}_${todayStr}`)]);

    await ctx.reply(message, Markup.inlineKeyboard(keyboard));
  } catch (e) {
    console.error('Error showing today sales:', e);
    await ctx.reply('❌ Ошибка при получении статистики: ' + (e.response?.data || e.message));
  }
};

// Show today's set sales - ONLY sets
const showTodaySets = async (ctx, conceptionFilter = null) => {
  try {
    await ctx.reply('⏳ Загружаю сеты за сегодня...');
    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];

    const data = await getIikoServerOlapData(['OrderWaiter.Name', 'DishName', 'DishGroup', 'Conception'], todayStr, todayStr);

    if (data.length === 0) {
      await ctx.reply('🍽️ Сетов за сегодня ещё не продано');
      return;
    }

    // Collect all conceptions (exclude Neon 4)
    const allConceptions = new Set();
    data.forEach(row => {
      const conception = row['Conception'] || 'Не указано';
      if (!(conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) &&
          !(conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
        allConceptions.add(conception);
      }
    });

    const employeeStats = {};
    data.forEach(row => {
      const waiterName = row['OrderWaiter.Name'] || 'Не указан';
      const dishName = row['DishName'] || '';
      const dishGroup = row['DishGroup'] || '';
      const conception = row['Conception'] || 'Не указано';
      const amount = row['DishAmountInt'] || 0;

      // Always exclude Neon 4
      if ((conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) ||
          (conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
        return;
      }

      if (conceptionFilter && conception !== conceptionFilter) {
        return;
      }

      const isSet = 
        (dishName && dishName.toLowerCase().includes('сет')) || 
        (dishGroup && dishGroup.toLowerCase().includes('сет'));

      if (isSet) {
        if (!employeeStats[waiterName]) {
          employeeStats[waiterName] = { totalSets: 0, sets: {}, conceptions: {} };
        }

        employeeStats[waiterName].totalSets += amount;
        
        if (!employeeStats[waiterName].conceptions[conception]) {
          employeeStats[waiterName].conceptions[conception] = 0;
        }
        employeeStats[waiterName].conceptions[conception] += amount;

        if (dishName) {
          if (!employeeStats[waiterName].sets[dishName]) {
            employeeStats[waiterName].sets[dishName] = 0;
          }
          employeeStats[waiterName].sets[dishName] += amount;
        }
      }
    });

    // Sort by total sets descending
    const sortedEmployees = Object.entries(employeeStats)
      .filter(([, stats]) => stats.totalSets > 0)
      .sort((a, b) => b[1].totalSets - a[1].totalSets);

    if (sortedEmployees.length === 0) {
      await ctx.reply('🍽️ Сетов за сегодня ещё не продано');
      return;
    }

    let message = `╔════════════════════════════════════╗
║       🍽️ ПРОДАЖИ СЕТОВ           ║
╠════════════════════════════════════╣
║  📅 ${today.toLocaleDateString('ru-RU')}
╠════════════════════════════════════╣`;

    sortedEmployees.forEach(([name, stats], index) => {
      message += `\n║  ${index + 1}. 👤 ${name}`;
      message += `\n║  └─ 🧮 Всего: ${stats.totalSets} сетов`;
      
      Object.entries(stats.conceptions).forEach(([conc, count]) => {
        message += `\n║      • ${conc}: ${count} шт.`;
      });
      
      Object.entries(stats.sets).forEach(([setName, count]) => {
        message += `\n║      • ${setName}: ${count} шт.`;
      });
    });
    
    message += `\n╚════════════════════════════════════╝`;

    // Create filter buttons
    const keyboard = [];
    const conceptionButtons = Array.from(allConceptions).map(conc => 
      Markup.button.callback(conc, `sets_filter_${conc}`)
    );
    while (conceptionButtons.length > 0) {
      keyboard.push(conceptionButtons.splice(0, 2));
    }
    keyboard.push([Markup.button.callback('📊 Все концепции', 'sets_filter_all')]);
    keyboard.push([Markup.button.callback('📥 Экспорт в Excel', `sets_export_${todayStr}_${todayStr}`)]);

    await ctx.reply(message, Markup.inlineKeyboard(keyboard));
  } catch (e) {
    console.error('Error showing today sets:', e);
    await ctx.reply('❌ Ошибка при получении статистики: ' + (e.response?.data || e.message));
  }
};

// Show top sales - today, ALL products
const showTopSales = async (ctx, conceptionFilter = null) => {
  try {
    await ctx.reply('⏳ Загружаю лучшие продажи за сегодня...');
    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];

    const data = await getIikoServerOlapData(['OrderWaiter.Name', 'Conception', 'OrderNum'], todayStr, todayStr);

    if (data.length === 0) {
      await ctx.reply('🏆 Лидеров продаж за сегодня ещё нет');
      return;
    }

    // Collect all conceptions (exclude Neon 4)
    const allConceptions = new Set();
    data.forEach(row => {
      const conception = row['Conception'] || 'Не указано';
      if (!(conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) &&
          !(conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
        allConceptions.add(conception);
      }
    });

    const employeeStats = {};
    data.forEach(row => {
      const waiterName = row['OrderWaiter.Name'] || 'Не указан';
      const conception = row['Conception'] || 'Не указано';
      const sum = row['DishDiscountSumInt'] || 0;
      const orderNum = row['OrderNum'] || Math.random();

      // Always exclude Neon 4
      if ((conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) ||
          (conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
        return;
      }

      if (conceptionFilter && conception !== conceptionFilter) {
        return;
      }

      if (!employeeStats[waiterName]) {
        employeeStats[waiterName] = { total: 0, conceptions: {}, orders: new Set() };
      }
      employeeStats[waiterName].total += sum;
      employeeStats[waiterName].orders.add(orderNum);
      if (!employeeStats[waiterName].conceptions[conception]) {
        employeeStats[waiterName].conceptions[conception] = 0;
      }
      employeeStats[waiterName].conceptions[conception] += sum;
    });

    const sortedEmployees = Object.entries(employeeStats).sort((a, b) => b[1].total - a[1].total);

    let message = `╔════════════════════════════════════╗
║       🏆 ЛУЧШИЕ ПРОДАЖИ          ║
╠════════════════════════════════════╣
║  📅 ${today.toLocaleDateString('ru-RU')}
╠════════════════════════════════════╣`;

    sortedEmployees.forEach(([name, stats], index) => {
      const medal = index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : `${index + 1}.`;
      const orderCount = stats.orders.size;
      const avgCheck = orderCount > 0 ? stats.total / orderCount : 0;
      message += `\n║  ${medal} 👤 ${name}`;
      message += `\n║  ├─ 💰 Итого: ${formatUZS(stats.total)}`;
      message += `\n║  ├─ 🧾 Чеков: ${orderCount}`;
      message += `\n║  └─ 📊 Средний: ${formatUZS(Math.round(avgCheck))}`;
      
      Object.entries(stats.conceptions).forEach(([conc, sum]) => {
        message += `\n║      • ${conc}: ${formatUZS(sum)}`;
      });
    });
    
    message += `\n╚════════════════════════════════════╝`;

    // Create filter buttons
    const keyboard = [];
    const conceptionButtons = Array.from(allConceptions).map(conc => 
      Markup.button.callback(conc, `top_filter_${conc}`)
    );
    while (conceptionButtons.length > 0) {
      keyboard.push(conceptionButtons.splice(0, 2));
    }
    keyboard.push([Markup.button.callback('📊 Все концепции', 'top_filter_all')]);
    keyboard.push([Markup.button.callback('📥 Экспорт в Excel', `top_export_${todayStr}_${todayStr}`)]);

    await ctx.reply(message, Markup.inlineKeyboard(keyboard));
  } catch (e) {
    console.error('Error showing top sales:', e);
    await ctx.reply('❌ Ошибка при получении статистики: ' + (e.response?.data || e.message));
  }
};

const isAdmin = async (userId) => {
  const snapshot = await get(ref(db, `admins/${userId}`));
  return userId === MAIN_ADMIN_ID || snapshot.exists();
};

const isApprovedUser = async (userId) => {
  const snapshot = await get(ref(db, `users/${userId}`));
  return snapshot.exists() && snapshot.val().status === 'approved';
};

const getAllUsers = async () => {
  const snapshot = await get(ref(db, 'users'));
  const users = snapshot.val() || {};
  return Object.entries(users).map(([id, data]) => ({ id: parseInt(id), ...data }));
};

const getUniquePositions = async () => {
  const users = await getAllUsers();
  const userPositions = users.map(u => u.position).filter(p => p);
  const allPositions = [...new Set([...PREDEFINED_POSITIONS, ...userPositions])];
  return allPositions;
};

const sendNotification = async (chatId, message) => {
  try {
    await bot.telegram.sendMessage(chatId, message);
  } catch (e) {
    console.error('Failed to send notification:', e.message);
  }
};

const createBeautifulTextReport = (data, title) => {
  let report = `╔══════════════════════════════════════════════════════════════╗\n`;
  report += `║                    📊 ${title.padEnd(41)}║\n`;
  report += `╠══════════════════════════════════════════════════════════════╣\n`;
  for (const [key, value] of Object.entries(data)) {
    const line = `║  ${key}: ${String(value).padEnd(49)}║\n`;
    report += line;
  }
  report += `╚══════════════════════════════════════════════════════════════╝`;
  return report;
};

const createExcelReport = async (tasks, fileName) => {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('Задачи');
  worksheet.columns = [
    { header: 'ID Задачи', key: 'id', width: 15 },
    { header: 'Заголовок', key: 'title', width: 30 },
    { header: 'Описание', key: 'description', width: 40 },
    { header: 'Исполнитель', key: 'assignee', width: 20 },
    { header: 'Должность', key: 'position', width: 20 },
    { header: 'Статус', key: 'status', width: 15 },
    { header: 'Дата создания', key: 'createdAt', width: 20 },
    { header: 'Повторяющаяся', key: 'recurring', width: 15 }
  ];
  worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  worksheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF4472C4' }
  };
  tasks.forEach(task => {
    worksheet.addRow({
      id: task.id,
      title: task.title,
      description: task.description,
      assignee: task.assigneeName || 'Не назначен',
      position: task.position || 'Не указана',
      status: task.status === 'pending' ? '⏳ В ожидании' : task.status === 'in_progress' ? '🔄 В работе' : task.status === 'completed' ? '✅ Завершена' : '❌ Отменена',
      createdAt: new Date(task.createdAt).toLocaleDateString('ru-RU'),
      recurring: task.recurring ? 'Да' : 'Нет'
    });
  });
  const filePath = path.join(__dirname, fileName);
  await workbook.xlsx.writeFile(filePath);
  return filePath;
};

const exportTodaySalesToExcel = async (fromDate, toDate, conceptionFilter = null) => {
  const data = await getIikoServerOlapData(['OrderWaiter.Name', 'Conception', 'OrderNum'], fromDate, toDate);
  
  const employeeStats = {};
  data.forEach(row => {
    const waiterName = row['OrderWaiter.Name'] || 'Не указан';
    const conception = row['Conception'] || 'Не указано';
    const sum = row['DishDiscountSumInt'] || 0;
    const orderNum = row['OrderNum'] || Math.random();

    if ((conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) ||
        (conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
      return;
    }

    if (conceptionFilter && conception !== conceptionFilter) {
      return;
    }

    if (!employeeStats[waiterName]) {
      employeeStats[waiterName] = { total: 0, conceptions: {}, orders: new Set() };
    }
    employeeStats[waiterName].total += sum;
    employeeStats[waiterName].orders.add(orderNum);
    if (!employeeStats[waiterName].conceptions[conception]) {
      employeeStats[waiterName].conceptions[conception] = 0;
    }
    employeeStats[waiterName].conceptions[conception] += sum;
  });

  const Excel = require('exceljs');
  const workbook = new Excel.Workbook();
  const worksheet = workbook.addWorksheet('Продажи');
  worksheet.columns = [
    { header: 'Сотрудник', key: 'employee', width: 30 },
    { header: 'Общая сумма', key: 'total', width: 20 },
    { header: 'Количество чеков', key: 'orders', width: 20 },
    { header: 'Средний чек', key: 'avgCheck', width: 20 }
  ];
  worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  worksheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF4472C4' }
  };

  Object.entries(employeeStats).sort((a, b) => b[1].total - a[1].total).forEach(([name, stats]) => {
    const avgCheck = stats.orders.size > 0 ? stats.total / stats.orders.size : 0;
    worksheet.addRow({
      employee: name,
      total: stats.total,
      orders: stats.orders.size,
      avgCheck: Math.round(avgCheck)
    });
  });

  const fileName = `sales_${fromDate}_${toDate}.xlsx`;
  const filePath = path.join(__dirname, fileName);
  await workbook.xlsx.writeFile(filePath);
  return filePath;
};

const exportTodaySetsToExcel = async (fromDate, toDate, conceptionFilter = null) => {
  const data = await getIikoServerOlapData(['OrderWaiter.Name', 'DishName', 'DishGroup', 'Conception'], fromDate, toDate);
  
  const employeeStats = {};
  data.forEach(row => {
    const waiterName = row['OrderWaiter.Name'] || 'Не указан';
    const dishName = row['DishName'] || '';
    const dishGroup = row['DishGroup'] || '';
    const conception = row['Conception'] || 'Не указано';
    const amount = row['DishAmountInt'] || 0;

    if ((conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) ||
        (conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
      return;
    }

    if (conceptionFilter && conception !== conceptionFilter) {
      return;
    }

    const isSet = 
      (dishName && dishName.toLowerCase().includes('сет')) || 
      (dishGroup && dishGroup.toLowerCase().includes('сет'));

    if (isSet) {
      if (!employeeStats[waiterName]) {
        employeeStats[waiterName] = { totalSets: 0, sets: {}, conceptions: {} };
      }
      employeeStats[waiterName].totalSets += amount;
      
      if (!employeeStats[waiterName].conceptions[conception]) {
        employeeStats[waiterName].conceptions[conception] = 0;
      }
      employeeStats[waiterName].conceptions[conception] += amount;

      if (dishName) {
        if (!employeeStats[waiterName].sets[dishName]) {
          employeeStats[waiterName].sets[dishName] = 0;
        }
        employeeStats[waiterName].sets[dishName] += amount;
      }
    }
  });

  const Excel = require('exceljs');
  const workbook = new Excel.Workbook();
  const worksheet = workbook.addWorksheet('Сеты');
  worksheet.columns = [
    { header: 'Сотрудник', key: 'employee', width: 30 },
    { header: 'Всего сетов', key: 'totalSets', width: 20 }
  ];
  worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  worksheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF4472C4' }
  };

  Object.entries(employeeStats)
    .filter(([, stats]) => stats.totalSets > 0)
    .sort((a, b) => b[1].totalSets - a[1].totalSets)
    .forEach(([name, stats]) => {
      worksheet.addRow({
        employee: name,
        totalSets: stats.totalSets
      });
    });

  const fileName = `sets_${fromDate}_${toDate}.xlsx`;
  const filePath = path.join(__dirname, fileName);
  await workbook.xlsx.writeFile(filePath);
  return filePath;
};

const exportAverageCheckToExcel = async (fromDate, toDate, conceptionFilter = null) => {
  const data = await getIikoServerOlapData(['OrderNum', 'Conception'], fromDate, toDate);
  
  let totalSum = 0;
  const uniqueOrders = new Set();
  
  data.forEach(row => {
    const sum = row['DishDiscountSumInt'] || 0;
    const orderNum = row['OrderNum'] || Math.random();
    const conception = row['Conception'] || 'Не указано';

    if ((conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) ||
        (conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
      return;
    }

    if (conceptionFilter && conception !== conceptionFilter) {
      return;
    }

    totalSum += sum;
    uniqueOrders.add(orderNum);
  });

  const avgCheck = uniqueOrders.size > 0 ? totalSum / uniqueOrders.size : 0;

  const Excel = require('exceljs');
  const workbook = new Excel.Workbook();
  const worksheet = workbook.addWorksheet('Средний чек');
  worksheet.columns = [
    { header: 'Период', key: 'period', width: 30 },
    { header: 'Общая сумма', key: 'totalSum', width: 20 },
    { header: 'Количество чеков', key: 'orders', width: 20 },
    { header: 'Средний чек', key: 'avgCheck', width: 20 }
  ];
  worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  worksheet.getRow(1).fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF4472C4' }
  };

  worksheet.addRow({
    period: `${fromDate} - ${toDate}`,
    totalSum: totalSum,
    orders: uniqueOrders.size,
    avgCheck: Math.round(avgCheck)
  });

  const fileName = `avg_check_${fromDate}_${toDate}.xlsx`;
  const filePath = path.join(__dirname, fileName);
  await workbook.xlsx.writeFile(filePath);
  return filePath;
};

const showAdminMenu = async (ctx) => {
  await ctx.reply(
    '👨‍💼 Панель администратора',
    Markup.keyboard([
      ['📋 Заявки на регистрацию', '👥 Сотрудники'],
      ['➕ Создать задачу', '📋 Все задачи'],
      ['👥 Управление группами', '➕ Добавить админа'],
      ['💰 Продажи сегодня', '🍽️ Сеты сегодня'],
      ['🏆 Лучшие продажи', '📊 Продажи сетов'],
      ['📊 Средний чек']
    ]).resize()
  );
};

const showUserMenu = async (ctx) => {
  await ctx.reply(
    '👋 Добро пожаловать!',
    Markup.keyboard([
      ['📋 Мои задачи', '📊 Моя статистика']
    ]).resize()
  );
};

const notifyAdminsAboutNewRequest = async (userId, userData) => {
  const adminsSnapshot = await get(ref(db, 'admins'));
  const admins = adminsSnapshot.val() || {};
  const adminIds = [MAIN_ADMIN_ID, ...Object.keys(admins).map(id => parseInt(id))];
  for (const adminId of adminIds) {
    try {
      await bot.telegram.sendMessage(
        adminId,
        `📋 Новая заявка на регистрацию!\n\n🆔 ID: ${userId}\n👤 Имя: ${userData.name}\n📛 Фамилия: ${userData.surname}\n💼 Должность: ${userData.position}\n📱 Никнейм: @${userData.username || 'Нет'}`,
        Markup.inlineKeyboard([
          [Markup.button.callback('✅ Одобрить', `approve_${userId}`)],
          [Markup.button.callback('❌ Отклонить', `reject_${userId}`)]
        ])
      );
    } catch (e) {
      console.error('Failed to send admin notification:', e.message);
    }
  }
};

const sendTaskNotification = async (taskId, taskData, oldStatus, newStatus) => {
  const users = await getAllUsers();
  const creator = users.find(u => u.id === taskData.createdBy);
  const assignee = taskData.assignedTo ? users.find(u => u.id === taskData.assignedTo) : null;

  let message = `📋 Задача "${taskData.title}"\nСтатус изменился: ${oldStatus} → ${newStatus}`;
  if (taskData.reason) {
    message += `\nПричина: ${taskData.reason}`;
  }

  // Notify creator
  if (taskData.createdBy) {
    await sendNotification(taskData.createdBy, message);
  }

  // Notify assignee
  if (taskData.assignedTo && taskData.assignedTo !== taskData.createdBy) {
    await sendNotification(taskData.assignedTo, message);
  }
};

bot.start(async (ctx) => {
  const userId = ctx.from.id;
  console.log('Bot started by user:', userId);
  const isAdminUser = await isAdmin(userId);
  const isApproved = await isApprovedUser(userId);
  if (isAdminUser) {
    await showAdminMenu(ctx);
  } else if (isApproved) {
    await showUserMenu(ctx);
  } else {
    await ctx.reply(
      '👋 Добро пожаловать!\n\nЧтобы начать работу, пожалуйста, зарегистрируйтесь.',
      Markup.keyboard([['📝 Регистрация']]).resize()
    );
  }
});

// Registration handlers
bot.hears('📝 Регистрация', async (ctx) => {
  console.log('Registration pressed by:', ctx.from.id);
  const userId = ctx.from.id;
  userStates[userId] = { state: 'reg_name' };
  await ctx.reply('✏️ Введите ваше имя:');
});

// Admin menu handlers
bot.hears('📋 Заявки на регистрацию', async (ctx) => {
  console.log('Заявки на регистрацию pressed by:', ctx.from.id);
  if (!await isAdmin(ctx.from.id)) return;
  const requestsSnapshot = await get(ref(db, 'registrationRequests'));
  const requests = requestsSnapshot.val() || {};
  if (Object.keys(requests).length === 0) {
    await ctx.reply('✅ Нет ожидающих заявок');
    return;
  }
  for (const [key, req] of Object.entries(requests)) {
    await ctx.reply(
      `📋 Заявка #${key.slice(0, 8)}\n\n🆔 ID: ${req.userId}\n👤 Имя: ${req.name}\n📛 Фамилия: ${req.surname}\n💼 Должность: ${req.position}\n📱 Никнейм: @${req.username || 'Нет'}`,
      Markup.inlineKeyboard([
        [Markup.button.callback('✅ Одобрить', `approve_${req.userId}`)],
        [Markup.button.callback('❌ Отклонить', `reject_${req.userId}`)]
      ])
    );
  }
});

bot.hears('👥 Сотрудники', async (ctx) => {
  console.log('Сотрудники pressed by:', ctx.from.id);
  if (!await isAdmin(ctx.from.id)) return;
  const users = await getAllUsers();
  if (users.length === 0) {
    await ctx.reply('👥 Нет зарегистрированных сотрудников');
    return;
  }
  let message = '👥 Список сотрудников:\n\n';
  for (const user of users) {
    message += `🆔 ${user.id}\n👤 ${user.name} ${user.surname}\n💼 ${user.position}\n📱 @${user.username || 'Нет'}`;
    if (user.iikoName) {
      message += `\n🔗 iiko: ${user.iikoName}`;
    }
    message += `\n─────────────────────\n`;
  }
  await ctx.reply(message);
});

bot.hears('➕ Создать задачу', async (ctx) => {
  console.log('Создать задачу pressed by:', ctx.from.id);
  const userId = ctx.from.id;
  if (!await isAdmin(userId)) return;
  userStates[userId] = { state: 'task_title' };
  await ctx.reply('✏️ Введите заголовок задачи:');
});

bot.hears('📋 Все задачи', async (ctx) => {
  console.log('Все задачи pressed by:', ctx.from.id);
  const userId = ctx.from.id;
  if (!await isAdmin(userId)) return;
  const tasksSnapshot = await get(ref(db, 'tasks'));
  const tasks = tasksSnapshot.val() || {};
  const tasksArray = Object.entries(tasks).map(([id, task]) => ({ id, ...task }));
  if (tasksArray.length === 0) {
    await ctx.reply('📋 Нет задач');
    return;
  }
  const statusCounts = { pending: 0, in_progress: 0, completed: 0, cancelled: 0 };
  for (const task of tasksArray) {
    statusCounts[task.status] = (statusCounts[task.status] || 0) + 1;
  }
  const stats = {
    'Всего задач': tasksArray.length,
    '⏳ В ожидании': statusCounts.pending,
    '🔄 В работе': statusCounts.in_progress,
    '✅ Завершено': statusCounts.completed,
    '❌ Отменено': statusCounts.cancelled
  };
  await ctx.reply(createBeautifulTextReport(stats, 'СТАТИСТИКА ЗАДАЧ'));
  const keyboard = [];
  for (const task of tasksArray) {
    keyboard.push([Markup.button.callback(`${task.status === 'pending' ? '⏳' : task.status === 'in_progress' ? '🔄' : task.status === 'completed' ? '✅' : '❌'} ${task.title}`, `view_task_${task.id}`)]);
  }
  keyboard.push([Markup.button.callback('📊 Экспорт в Excel', 'export_tasks_excel')]);
  await ctx.reply('📋 Выберите задачу для просмотра:', Markup.inlineKeyboard(keyboard));
});

// User menu handlers
bot.hears('📋 Мои задачи', async (ctx) => {
  console.log('Мои задачи pressed by:', ctx.from.id);
  const userId = ctx.from.id;
  const isAdminUser = await isAdmin(userId);
  const users = await getAllUsers();
  const currentUser = users.find(u => u.id === userId);
  const tasksSnapshot = await get(ref(db, 'tasks'));
  const tasks = tasksSnapshot.val() || {};
  
  const myTasks = Object.entries(tasks).filter(([id, task]) => {
    if (isAdminUser) {
      return task.createdBy === userId;
    }
    // Only show pending tasks for employees (accepted tasks disappear)
    return (task.assignedTo === userId || (task.position && currentUser && task.position === currentUser.position)) && task.status === 'pending';
  }).map(([id, task]) => ({ id, ...task }));

  if (myTasks.length === 0) {
    await ctx.reply('✅ Нет активных задач');
    return;
  }
  
  let message = '📋 Ваши задачи:\n\n';
  const keyboard = [];
  for (const task of myTasks) {
    const statusEmoji = task.status === 'pending' ? '⏳' : task.status === 'in_progress' ? '🔄' : task.status === 'completed' ? '✅' : '❌';
    message += `${statusEmoji} ${task.title}\n   ${task.description}\n   ───────────────\n`;
    
    if (!isAdminUser) {
      if (task.status === 'pending') {
        keyboard.push([Markup.button.callback('✅ Принять', `user_accept_task_${task.id}`)]);
        keyboard.push([Markup.button.callback('❌ Отказаться', `user_decline_task_${task.id}`)]);
      } else if (task.status === 'in_progress') {
        keyboard.push([Markup.button.callback('📸 Отправить фото отчет', `user_complete_task_${task.id}`)]);
        keyboard.push([Markup.button.callback('❌ Отказаться', `user_decline_task_${task.id}`)]);
      }
    }
  }
  
  if (keyboard.length > 0) {
    await ctx.reply(message, Markup.inlineKeyboard(keyboard));
  } else {
    await ctx.reply(message);
  }
});

bot.hears(' Фотоотчет', async (ctx) => {
  const userId = ctx.from.id;
  if (!await isApprovedUser(userId)) return;
  userStates[userId] = { state: 'photo_desc' };
  await ctx.reply('✏️ Введите описание фотоотчета:');
});

bot.hears('💳 Карта лояльности', async (ctx) => {
  const userId = ctx.from.id;
  if (!await isApprovedUser(userId)) return;
  userStates[userId] = { state: 'loyalty_phone' };
  await ctx.reply('📱 Введите номер телефона гостя:');
});

bot.hears('📊 Моя статистика', async (ctx) => {
  const userId = ctx.from.id;
  if (!await isApprovedUser(userId)) return;
  const users = await getAllUsers();
  const currentUser = users.find(u => u.id === userId);
  
  let report = `╔════════════════════════════════════╗
║          🍽️ ПРОДАЖИ СЕТОВ          ║
╠════════════════════════════════════╣
║  👤 ${currentUser?.name || 'Сотрудник'} ${currentUser?.surname || ''}
╠════════════════════════════════════╣`;

  // Get iiko stats using linked account
  try {
    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];
    
    // Get OLAP data grouped by waiter, dish name, dish group
    const data = await getIikoServerOlapData(['OrderWaiter.Name', 'DishName', 'DishGroup'], todayStr, todayStr);
    
    // Check if user has linked iiko account
    if (currentUser?.iikoId || currentUser?.iikoName) {
      // Filter data for this employee
      const employeeData = data.filter(row => {
        const rowWaiterName = row['OrderWaiter.Name']?.toLowerCase() || '';
        if (currentUser.iikoName) {
          return rowWaiterName === currentUser.iikoName.toLowerCase();
        }
        // If no iikoName but we have iikoId, but OLAP uses name, so just use name matching
        return rowWaiterName.includes(currentUser.name.toLowerCase()) && rowWaiterName.includes(currentUser.surname.toLowerCase());
      });
      
      if (employeeData.length > 0) {
        // Calculate set sales
        const setSales = {};
        
        employeeData.forEach(row => {
          const amount = row['DishAmountInt'] || 0;
          const dishName = row['DishName'] || '';
          const dishGroup = row['DishGroup'] || '';
          
          if (dishName) {
            // Check if it's a set
            const isSet = dishName.toLowerCase().includes('сет') || dishGroup.toLowerCase().includes('сет');
            if (isSet) {
              if (!setSales[dishName]) {
                setSales[dishName] = 0;
              }
              setSales[dishName] += amount;
            }
          }
        });
        
        // Show set sales if any
        const totalSets = Object.values(setSales).reduce((a, b) => a + b, 0);
        if (totalSets > 0) {
          const sortedSets = Object.entries(setSales).sort((a, b) => b[1] - a[1]);
          sortedSets.forEach(([setName, count], index) => {
            const prefix = index === sortedSets.length - 1 ? '└─' : '├─';
            report += `\n║  ${prefix} ${setName}: ${count} шт.`;
          });
          report += `\n╠════════════════════════════════════╣
║  📊 ИТОГО СЕТОВ: ${totalSets} шт.
╚════════════════════════════════════╝`;
        } else {
          report += `\n║  └─ Сетов сегодня не продано
╚════════════════════════════════════╝`;
        }
      } else {
        report += `\n║  ⚠️ Данных по продажам не найдено
╚════════════════════════════════════╝`;
      }
    } else {
      report += `\n║  ⚠️ Аккаунт не связан с iiko
║  Обратитесь к администратору
╚════════════════════════════════════╝`;
    }
  } catch (e) {
    console.error('Error getting iiko stats:', e);
    report += `\n║  ⚠️ Не удалось загрузить данные из iiko
╚════════════════════════════════════╝`;
  }
  
  await ctx.reply(report);
});

bot.hears('👥 Управление группами', async (ctx) => {
  if (!await isAdmin(ctx.from.id)) return;
  await ctx.reply('👥 Управление группами:\n\nЧтобы добавить группу для фотоотчетов:\n1. Добавьте бота в группу\n2. Введите команду /addgroup в группе');
});

bot.hears('➕ Добавить админа', async (ctx) => {
  const userId = ctx.from.id;
  if (!await isAdmin(userId)) return;
  userStates[userId] = { state: 'add_admin' };
  await ctx.reply('🆔 Введите ID пользователя для добавления в админы:');
});

// Predefined categories for iiko employees
const IIKO_CATEGORIES = ['Кассир', 'Официант', 'Бармен', 'Колл-центр', 'Менеджер', 'Системный админ', 'ЭЧары'];

// Helper function to show iiko stats
const showIikoStats = async (ctx, showHidden = false, page = 1, limit = 15) => {
  try {
    // Get access token
    const token = await getIikoAccessToken();
    
    // Get organizations
    const organizations = await getIikoOrganizations(token);
    if (!organizations || organizations.length === 0) {
      await ctx.reply('❌ Не найдено организаций в iiko');
      return;
    }
    
    const organizationIds = organizations.map(org => org.id);
    
    // Get today's start and end dates
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);
    
    // Get orders and calculate sales
    const orders = await getIikoDeliveriesForDateRange(token, organizationIds, todayStart, todayEnd);
    const employeeStats = calculateEmployeeStats(orders);
    const setStats = calculateSetStats(orders);
    
    // Get all employees from iiko
    const employees = await getIikoCouriers(token, organizationIds);
    const activeEmployees = employees.filter(emp => !emp.isDeleted);
    console.log('👥 Employees from iiko:', employees.length, 'total,', activeEmployees.length, 'active');
    console.log('👥 Active employees list:', activeEmployees.map(e => ({ id: e.id, name: [e.firstName, e.middleName, e.lastName].filter(Boolean).join(' ') || e.displayName, code: e.code })));
    
    // Get saved categories and hidden employees from DB
    const categoriesSnap = await get(ref(db, 'iikoEmployeeCategories'));
    const categories = categoriesSnap.val() || {};
    const hiddenSnap = await get(ref(db, 'iikoHiddenEmployees'));
    const hidden = hiddenSnap.val() || {};
    
    // Filter out hidden employees (if not showing hidden)
    const visibleEmployees = activeEmployees.filter(emp => showHidden || !hidden[emp.id]);
    
    // Create a flat list of all visible non-hidden employees
    const flatEmployeeList = [];
    const hiddenList = [];
    IIKO_CATEGORIES.forEach(cat => {
      const emps = visibleEmployees.filter(e => !hidden[e.id] && categories[e.id] === cat);
      emps.forEach(emp => flatEmployeeList.push({ ...emp, category: cat }));
    });
    visibleEmployees.filter(e => !hidden[e.id] && !categories[e.id]).forEach(emp => 
      flatEmployeeList.push({ ...emp, category: 'uncategorized' })
    );
    visibleEmployees.filter(e => hidden[e.id]).forEach(emp => hiddenList.push(emp));

    // Calculate total pages
    const totalItems = flatEmployeeList.length + (showHidden ? hiddenList.length : 0);
    const totalPages = Math.ceil(totalItems / limit);
    
    // Get current page items
    const start = (page - 1) * limit;
    const end = start + limit;
    const pageItems = [
      ...flatEmployeeList,
      ...(showHidden ? hiddenList : [])
    ].slice(start, end);
    
    // Create response and keyboard
    let message = '💵 Статистика iiko\n\n';
    message += `🏢 Организация: ${organizations[0].name}\n`;
    message += `📅 Дата: ${new Date().toLocaleDateString('ru-RU')} ${new Date().toLocaleTimeString('ru-RU')}\n`;
    message += `📦 Заказов за сегодня: ${orders.length}\n`;
    message += `👥 Активных сотрудников: ${activeEmployees.length}\n`;
    message += `👁️ Скрытых сотрудников: ${Object.keys(hidden).length}\n`;
    message += `📄 Страница ${page}/${totalPages}\n\n`;
    
    // Create inline keyboard
    const keyboard = [];
    // Toggle hidden button
    keyboard.push([
      Markup.button.callback(showHidden ? '🙈 Скрыть скрытых' : '👁️ Показать скрытых', `iiko_toggle_hidden_${!showHidden}`)
    ]);
    
    // Add current page items
    pageItems.forEach(item => {
      const emp = item;
      const fullName = [emp.firstName, emp.middleName, emp.lastName].filter(Boolean).join(' ');
      const displayName = fullName || emp.displayName || 'Без имени';
      const sales = employeeStats[emp.id]?.totalSales || 0;
      const isHidden = hidden[emp.id];
      
      // Get set stats for this employee
      let setInfo = '';
      if (setStats[emp.id]) {
        const setCount = Object.values(setStats[emp.id]).reduce((a, b) => a + b, 0);
        setInfo = ` | 🍽️ Сетов: ${setCount}`;
      }
      
      const buttonRow = [];
      if (isHidden) {
        buttonRow.push(
          Markup.button.callback(`👁️ ${displayName} ${emp.code ? `(${emp.code})` : ''} — ${sales.toFixed(0)} ₽${setInfo}`, `iiko_assign_${emp.id}`),
          Markup.button.callback('👁️ Показать', `iiko_show_${emp.id}`)
        );
      } else {
        const categoryLabel = item.category === 'uncategorized' ? '[не назначено]' : `[${item.category}]`;
        buttonRow.push(
          Markup.button.callback(`${displayName} ${emp.code ? `(${emp.code})` : ''} ${categoryLabel} — ${sales.toFixed(0)} ₽${setInfo}`, `iiko_assign_${emp.id}`),
          Markup.button.callback('🙈', `iiko_hide_${emp.id}`)
        );
      }
      keyboard.push(buttonRow);
    });
    
    // Add pagination buttons
    const paginationButtons = [];
    if (page > 1) {
      paginationButtons.push(Markup.button.callback('⬅️ Предыдущая', `iiko_page_${page - 1}_${showHidden}`));
    }
    if (page < totalPages) {
      paginationButtons.push(Markup.button.callback('Следующая ➡️', `iiko_page_${page + 1}_${showHidden}`));
    }
    if (paginationButtons.length > 0) {
      keyboard.push(paginationButtons);
    }
    
    // Edit or reply depending on if it's a callback or a message
    try {
      if (ctx.callbackQuery) {
        await ctx.editMessageText(message, Markup.inlineKeyboard(keyboard));
      } else {
        await ctx.reply(message, Markup.inlineKeyboard(keyboard));
      }
    } catch (e) {
      console.error('Error sending iiko stats message:', e);
      // Если не можем редактировать, попробуем отправить новое сообщение
      try {
        await ctx.reply(message, Markup.inlineKeyboard(keyboard));
      } catch (e2) {
        console.error('Error sending new message:', e2);
      }
    }
    
  } catch (error) {
    console.error('Error with iiko integration:', error);
    if (error.response) {
      console.error('Response status:', error.response.status);
      console.error('Response data:', JSON.stringify(error.response.data, null, 2));
    }
    const replyText = '❌ Ошибка при получении данных из iiko. Проверьте API ключ и подключение.';
    if (ctx.callbackQuery) {
      await ctx.editMessageText(replyText);
    } else {
      await ctx.reply(replyText);
    }
  }
};

bot.command('reset_iiko_data', async (ctx) => {
  const userId = ctx.from.id;
  if (!await isAdmin(userId)) {
    await ctx.reply('❌ Нет доступа!');
    return;
  }
  await ctx.reply('⏳ Сбрасываю данные iiko...');
  await remove(ref(db, 'iikoEmployeeCategories'));
  await remove(ref(db, 'iikoHiddenEmployees'));
  await ctx.reply('✅ Данные iiko сброшены!');
  await showIikoStats(ctx, false);
});

bot.hears('💰 Продажи сегодня', async (ctx) => {
  console.log('Today sales pressed by:', ctx.from.id);
  const userId = ctx.from.id;
  if (!await isAdmin(userId)) return;
  await showTodaySales(ctx);
});

bot.hears('🍽️ Сеты сегодня', async (ctx) => {
  console.log('Today sets pressed by:', ctx.from.id);
  const userId = ctx.from.id;
  if (!await isAdmin(userId)) return;
  await showTodaySets(ctx);
});

bot.hears('🏆 Лучшие продажи', async (ctx) => {
  console.log('Top sales pressed by:', ctx.from.id);
  const userId = ctx.from.id;
  if (!await isAdmin(userId)) return;
  await showTopSales(ctx);
});

const showAverageCheck = async (ctx, fromDate, toDate, conceptionFilter = null) => {
  try {
    await ctx.reply('⏳ Загружаю данные...');
    const data = await getIikoServerOlapData(['OrderNum', 'Conception'], fromDate, toDate);
    
    if (data.length === 0) {
      await ctx.reply('⚠️ Нет данных за выбранный период');
      return;
    }

    // Collect all conceptions from ALL data (without any filter)
    const allConceptions = new Set();
    data.forEach(row => {
      const conception = row['Conception'] || 'Не указано';
      // Also exclude "Неон 4" and "Neon 4"
      if (!(conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) &&
          !(conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
        allConceptions.add(conception);
      }
    });

    let totalSum = 0;
    const uniqueOrders = new Set();
    
    data.forEach(row => {
      const sum = row['DishDiscountSumInt'] || 0;
      const orderNum = row['OrderNum'] || Math.random();
      const conception = row['Conception'] || 'Не указано';

      // Always exclude "Неон 4" first
      if ((conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) ||
          (conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
        return;
      }

      if (conceptionFilter && conception !== conceptionFilter) {
        return;
      }

      totalSum += sum;
      uniqueOrders.add(orderNum);
    });

    const avgCheck = uniqueOrders.size > 0 ? totalSum / uniqueOrders.size : 0;

    let message = `╔════════════════════════════════════╗
║        📊 Средний чек             ║
╠════════════════════════════════════╣
║  📅 Период: ${fromDate} - ${toDate}
╠════════════════════════════════════╣
║  💰 Общая сумма: ${formatUZS(totalSum)}
║  🧾 Количество чеков: ${uniqueOrders.size}
║  📊 Средний чек: ${formatUZS(Math.round(avgCheck))}
╚════════════════════════════════════╝`;

    // Create filter buttons
    const keyboard = [];
    const conceptionButtons = Array.from(allConceptions).map(conc => 
      Markup.button.callback(conc, `avg_filter_${conc}_${fromDate}_${toDate}`)
    );
    while (conceptionButtons.length > 0) {
      keyboard.push(conceptionButtons.splice(0, 2));
    }
    keyboard.push([Markup.button.callback('📊 Все концепции', `avg_filter_all_${fromDate}_${toDate}`)]);
    keyboard.push([Markup.button.callback('📥 Экспорт в Excel', `avg_export_${fromDate}_${toDate}`)]);

    await ctx.reply(message, Markup.inlineKeyboard(keyboard));
  } catch (error) {
    console.error('Error getting average check:', error);
    const replyText = '❌ Ошибка при получении данных: ' + (error.response?.data || error.message);
    await ctx.reply(replyText);
  }
};

bot.hears('📊 Средний чек', async (ctx) => {
  console.log('Average check pressed by:', ctx.from.id);
  const userId = ctx.from.id;
  if (!await isAdmin(userId)) return;

  userStates[userId] = { state: 'avg_from_date' };

  await ctx.reply(
    '📅 Введите начальную дату в формате ГГГГ-ММ-ДД (например, 2026-06-01):\n' +
    'Или нажмите на кнопку для быстрого выбора:',
    Markup.keyboard([
      ['Сегодня', 'Вчера'],
      ['Последние 7 дней', 'Последние 30 дней']
    ]).resize()
  );
});

// Helper function to show set sales stats with custom date range
const showSetSales = async (ctx, fromDate, toDate, conceptionFilter = null) => {
  try {
    await ctx.reply('⏳ Загружаю данные о продажах сетов...');
    
    const data = await getIikoServerOlapData(['OrderWaiter.Name', 'DishName', 'DishGroup', 'Conception'], fromDate, toDate);
    
    if (data.length === 0) {
      await ctx.reply('⚠️ Нет данных за выбранный период');
      return;
    }

    // Collect all conceptions (exclude Neon 4)
    const allConceptions = new Set();
    data.forEach(row => {
      const conception = row['Conception'] || 'Не указано';
      if (!(conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) &&
          !(conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
        allConceptions.add(conception);
      }
    });
    
    const employeeStats = {};
    data.forEach(row => {
      const waiterName = row['OrderWaiter.Name'] || 'Не указан';
      const dishName = row['DishName'] || '';
      const dishGroup = row['DishGroup'] || '';
      const conception = row['Conception'] || 'Не указано';
      const sum = row['DishDiscountSumInt'] || 0;
      const amount = row['DishAmountInt'] || 0;

      // Always exclude Neon 4
      if ((conception.toLowerCase().includes('неон') && conception.toLowerCase().includes('4')) ||
          (conception.toLowerCase().includes('neon') && conception.toLowerCase().includes('4'))) {
        return;
      }

      if (conceptionFilter && conception !== conceptionFilter) {
        return;
      }
      
      const isSet = 
        (dishName && dishName.toLowerCase().includes('сет')) || 
        (dishGroup && dishGroup.toLowerCase().includes('сет'));
      
      if (isSet) {
        if (!employeeStats[waiterName]) {
          employeeStats[waiterName] = { totalSum: 0, totalSets: 0, sets: {}, conceptions: {} };
        }
        employeeStats[waiterName].totalSum += sum;
        employeeStats[waiterName].totalSets += amount;
        
        if (!employeeStats[waiterName].conceptions[conception]) {
          employeeStats[waiterName].conceptions[conception] = 0;
        }
        employeeStats[waiterName].conceptions[conception] += amount;
        
        if (dishName) {
          if (!employeeStats[waiterName].sets[dishName]) {
            employeeStats[waiterName].sets[dishName] = 0;
          }
          employeeStats[waiterName].sets[dishName] += amount;
        }
      }
    });
    
    // Sort by total sets descending
    const sortedEmployees = Object.entries(employeeStats)
      .filter(([, stats]) => stats.totalSets > 0)
      .sort((a, b) => b[1].totalSets - a[1].totalSets);
    
    let message = `╔════════════════════════════════════╗
║       🍽️ ПРОДАЖИ СЕТОВ           ║
╠════════════════════════════════════╣
║  📅 Период: ${fromDate} - ${toDate}
╠════════════════════════════════════╣`;

    sortedEmployees.forEach(([waiterName, stats], index) => {
      message += `\n║  ${index + 1}. 👤 ${waiterName}`;
      message += `\n║  ├─ 💰 Общая сумма: ${formatUZS(stats.totalSum)}`;
      message += `\n║  └─ 🍽️ Всего: ${stats.totalSets} сетов`;
      
      Object.entries(stats.conceptions).forEach(([conc, count]) => {
        message += `\n║      • ${conc}: ${count} шт.`;
      });
      
      Object.entries(stats.sets).forEach(([setName, count]) => {
        message += `\n║      • ${setName}: ${count} шт.`;
      });
    });
    
    message += `\n╚════════════════════════════════════╝`;

    // Create filter buttons
    const keyboard = [];
    const conceptionButtons = Array.from(allConceptions).map(conc => 
      Markup.button.callback(conc, `setperiod_filter_${conc}_${fromDate}_${toDate}`)
    );
    while (conceptionButtons.length > 0) {
      keyboard.push(conceptionButtons.splice(0, 2));
    }
    keyboard.push([Markup.button.callback('📊 Все концепции', `setperiod_filter_all_${fromDate}_${toDate}`)]);
    keyboard.push([Markup.button.callback('📥 Экспорт в Excel', `setperiod_export_${fromDate}_${toDate}`)]);

    await ctx.reply(message, Markup.inlineKeyboard(keyboard));
  } catch (error) {
    console.error('Error getting set sales stats:', error);
    const replyText = '❌ Ошибка при получении данных: ' + (error.response?.data || error.message);
    await ctx.reply(replyText);
  }
};

bot.hears('📊 Продажи сетов', async (ctx) => {
  console.log('Set sales pressed by:', ctx.from.id);
  const userId = ctx.from.id;
  if (!await isAdmin(userId)) return;
  
  userStates[userId] = { state: 'set_sales_from_date' };
  
  await ctx.reply(
    '📅 Введите начальную дату в формате ГГГГ-ММ-ДД (например, 2026-06-01):\n' +
    'Или нажмите на кнопку для быстрого выбора:',
    Markup.keyboard([
      ['Сегодня', 'Вчера'],
      ['Последние 7 дней', 'Последние 30 дней']
    ]).resize()
  );
});

// Handler for set sales date input and average check date input
bot.on('text', async (ctx, next) => {
  const userId = ctx.from.id;
  const state = userStates[userId]?.state;
  
  if (state === 'set_sales_from_date') {
    let fromDate, toDate;
    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    const yesterdayStr = yesterday.toISOString().split('T')[0];
    const weekAgo = new Date(today);
    weekAgo.setDate(today.getDate() - 7);
    const weekAgoStr = weekAgo.toISOString().split('T')[0];
    const monthAgo = new Date(today);
    monthAgo.setDate(today.getDate() - 30);
    const monthAgoStr = monthAgo.toISOString().split('T')[0];
    
    switch (ctx.message.text) {
      case 'Сегодня':
        fromDate = todayStr;
        toDate = todayStr;
        break;
      case 'Вчера':
        fromDate = yesterdayStr;
        toDate = yesterdayStr;
        break;
      case 'Последние 7 дней':
        fromDate = weekAgoStr;
        toDate = todayStr;
        break;
      case 'Последние 30 дней':
        fromDate = monthAgoStr;
        toDate = todayStr;
        break;
      default:
        // Check if input is valid date
        const inputDate = new Date(ctx.message.text);
        if (!isNaN(inputDate.getTime())) {
          userStates[userId] = { state: 'set_sales_to_date', fromDate: ctx.message.text };
          await ctx.reply('📅 Теперь введите конечную дату в формате ГГГГ-ММ-ДД:');
          return;
        } else {
          await ctx.reply('❌ Неправильный формат даты. Попробуйте снова.');
          return;
        }
    }
    
    // Clear state and show stats
    userStates[userId] = null;
    await showAdminMenu(ctx);
    await showSetSales(ctx, fromDate, toDate);
    return;
  }
  
  if (state === 'set_sales_to_date') {
    const fromDate = userStates[userId].fromDate;
    const toDate = ctx.message.text;
    
    // Check if toDate is valid
    const inputDate = new Date(toDate);
    if (isNaN(inputDate.getTime())) {
      await ctx.reply('❌ Неправильный формат даты. Попробуйте снова.');
      return;
    }
    
    // Clear state and show stats
    userStates[userId] = null;
    await showAdminMenu(ctx);
    await showSetSales(ctx, fromDate, toDate);
    return;
  }
  
  if (state === 'avg_from_date') {
    let fromDate, toDate;
    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    const yesterdayStr = yesterday.toISOString().split('T')[0];
    const weekAgo = new Date(today);
    weekAgo.setDate(today.getDate() - 7);
    const weekAgoStr = weekAgo.toISOString().split('T')[0];
    const monthAgo = new Date(today);
    monthAgo.setDate(today.getDate() - 30);
    const monthAgoStr = monthAgo.toISOString().split('T')[0];
    
    switch (ctx.message.text) {
      case 'Сегодня':
        fromDate = todayStr;
        toDate = todayStr;
        break;
      case 'Вчера':
        fromDate = yesterdayStr;
        toDate = yesterdayStr;
        break;
      case 'Последние 7 дней':
        fromDate = weekAgoStr;
        toDate = todayStr;
        break;
      case 'Последние 30 дней':
        fromDate = monthAgoStr;
        toDate = todayStr;
        break;
      default:
        // Check if input is valid date
        const inputDate = new Date(ctx.message.text);
        if (!isNaN(inputDate.getTime())) {
          userStates[userId] = { state: 'avg_to_date', fromDate: ctx.message.text };
          await ctx.reply('📅 Теперь введите конечную дату в формате ГГГГ-ММ-ДД:');
          return;
        } else {
          await ctx.reply('❌ Неправильный формат даты. Попробуйте снова.');
          return;
        }
    }
    
    // Clear state and show stats
    userStates[userId] = null;
    await showAdminMenu(ctx);
    await showAverageCheck(ctx, fromDate, toDate);
    return;
  }
  
  if (state === 'avg_to_date') {
    const fromDate = userStates[userId].fromDate;
    const toDate = ctx.message.text;
    
    // Check if toDate is valid
    const inputDate = new Date(toDate);
    if (isNaN(inputDate.getTime())) {
      await ctx.reply('❌ Неправильный формат даты. Попробуйте снова.');
      return;
    }
    
    // Clear state and show stats
    userStates[userId] = null;
    await showAdminMenu(ctx);
    await showAverageCheck(ctx, fromDate, toDate);
    return;
  }
  
  await next();
});

bot.command('stats', async (ctx) => {
  console.log('/stats pressed by:', ctx.from.id);
  const userId = ctx.from.id;
  if (!await isAdmin(userId)) return;
  await ctx.reply('⏳ Загружаю данные из iiko...');
  await showIikoStats(ctx, false);
});

bot.hears('💵 Статистика iiko', async (ctx) => {
  console.log('iiko stats pressed by:', ctx.from.id);
  const userId = ctx.from.id;
  if (!await isAdmin(userId)) return;
  await ctx.reply('⏳ Загружаю данные из iiko...');
  await showIikoStats(ctx, false);
});

// Action handlers (all callback buttons)
bot.action(/.+/, async (ctx) => {
  const action = ctx.callbackQuery.data;
  const userId = ctx.from.id;
  console.log('Action received:', action);

  // Handle iiko assign category (now shows sales first!)
  if (action.startsWith('iiko_assign_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    await ctx.answerCbQuery(); // Always answer callback queries!
    const employeeId = action.replace('iiko_assign_', '');
    
    // Get employee details and sales
    let employeeName = 'Сотрудник';
    let salesStats = null;
    let setStats = null;
    try {
      const token = await getIikoAccessToken();
      const organizations = await getIikoOrganizations(token);
      const organizationIds = organizations.map(o => o.id);
      const employees = await getIikoCouriers(token, organizationIds);
      const emp = employees.find(e => e.id === employeeId);
      if (emp) {
        const fullName = [emp.firstName, emp.middleName, emp.lastName].filter(Boolean).join(' ');
        employeeName = fullName || emp.displayName || 'Сотрудник';
      }
      
      // Get today's orders
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      const todayEnd = new Date();
      todayEnd.setHours(23, 59, 59, 999);
      const orders = await getIikoDeliveriesForDateRange(token, organizationIds, todayStart, todayEnd);
      
      // Calculate sales and sets for this employee
      const allSalesStats = calculateEmployeeStats(orders);
      const allSetStats = calculateSetStats(orders);
      salesStats = allSalesStats[employeeId];
      setStats = allSetStats[employeeId];
      
    } catch (e) {
      console.error('Error getting employee sales:', e);
    }

    // Build message with sales
    let message = `👤 ${employeeName}\n\n`;
    if (salesStats) {
      message += `💰 Продажи за сегодня: ${salesStats.totalSales.toFixed(0)} ₽\n`;
      message += `📦 Заказов: ${salesStats.orderCount}\n`;
      if (salesStats.orderCount > 0) {
        message += `📊 Средний чек: ${salesStats.averageCheck.toFixed(0)} ₽\n`;
      }
    } else {
      message += `💰 Продажи за сегодня: 0 ₽\n`;
    }
    
    if (setStats) {
      message += `\n🍽️ Проданные сеты:\n`;
      for (const [setName, count] of Object.entries(setStats)) {
        message += `  • ${setName}: ${count} шт.\n`;
      }
    } else {
      message += `\n🍽️ Проданные сеты: нет\n`;
    }

    // Show category selection keyboard
    const keyboard = IIKO_CATEGORIES.map(cat => [
      Markup.button.callback(cat, `iiko_set_category_${employeeId}_${encodeURIComponent(cat)}`)
    ]);
    // Add back button!
    keyboard.push([Markup.button.callback('🔙 Назад', 'iiko_cancel')]);
    
    try {
      await ctx.editMessageText(
        message,
        Markup.inlineKeyboard(keyboard)
      );
    } catch (e) {
      console.error('Error editing message:', e);
      await ctx.reply(message, Markup.inlineKeyboard(keyboard));
    }
    return;
  }

  // Handle iiko hide employee
  if (action.startsWith('iiko_hide_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const employeeId = action.replace('iiko_hide_', '');
    await set(ref(db, `iikoHiddenEmployees/${employeeId}`), true);
    await ctx.answerCbQuery('✅ Сотрудник скрыт!');
    await showIikoStats(ctx, false);
    return;
  }

  // Handle iiko show employee
  if (action.startsWith('iiko_show_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const employeeId = action.replace('iiko_show_', '');
    await remove(ref(db, `iikoHiddenEmployees/${employeeId}`));
    await ctx.answerCbQuery('✅ Сотрудник снова видим!');
    await showIikoStats(ctx, true);
    return;
  }

  // Handle iiko page change
  if (action.startsWith('iiko_page_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const parts = action.split('_');
    const page = parseInt(parts[2]);
    const showHidden = parts[3] === 'true';
    await ctx.answerCbQuery();
    await showIikoStats(ctx, showHidden, page);
    return;
  }

  // Handle iiko toggle hidden employees
  if (action.startsWith('iiko_toggle_hidden_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const showHidden = action.replace('iiko_toggle_hidden_', '') === 'true';
    await showIikoStats(ctx, showHidden);
    return;
  }

  // Handle iiko set category
  if (action.startsWith('iiko_set_category_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const parts = action.split('_');
    const employeeId = parts[3];
    const category = decodeURIComponent(parts.slice(4).join('_')); // Decode category
    
    // Save to Firebase
    await set(ref(db, `iikoEmployeeCategories/${employeeId}`), category);
    await ctx.answerCbQuery('✅ Категория сохранена!');
    await showIikoStats(ctx, false); // Refresh stats!
    return;
  }

  // Handle iiko cancel
  if (action === 'iiko_cancel') {
    await ctx.answerCbQuery('');
    await showIikoStats(ctx, false);
    return;
  }

  // Handle sales filter
  if (action.startsWith('sales_filter_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    await ctx.answerCbQuery('');
    const filter = action.replace('sales_filter_', '');
    if (filter === 'all') {
      await showTodaySales(ctx);
    } else {
      await showTodaySales(ctx, filter);
    }
    return;
  }

  // Handle sets filter
  if (action.startsWith('sets_filter_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    await ctx.answerCbQuery('');
    const filter = action.replace('sets_filter_', '');
    if (filter === 'all') {
      await showTodaySets(ctx);
    } else {
      await showTodaySets(ctx, filter);
    }
    return;
  }

  // Handle top sales filter
  if (action.startsWith('top_filter_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    await ctx.answerCbQuery('');
    const filter = action.replace('top_filter_', '');
    if (filter === 'all') {
      await showTopSales(ctx);
    } else {
      await showTopSales(ctx, filter);
    }
    return;
  }

  // Handle set period filter
  if (action.startsWith('setperiod_filter_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    await ctx.answerCbQuery('');
    const parts = action.split('_');
    const filter = parts[2];
    const fromDate = parts[3];
    const toDate = parts[4];
    if (filter === 'all') {
      await showSetSales(ctx, fromDate, toDate);
    } else {
      await showSetSales(ctx, fromDate, toDate, filter);
    }
    return;
  }

  // Handle average check filter
  if (action.startsWith('avg_filter_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    await ctx.answerCbQuery('');
    const parts = action.split('_');
    const filter = parts[2];
    const fromDate = parts[3];
    const toDate = parts[4];
    if (filter === 'all') {
      await showAverageCheck(ctx, fromDate, toDate);
    } else {
      await showAverageCheck(ctx, fromDate, toDate, filter);
    }
    return;
  }

  // Handle sales export
  if (action.startsWith('sales_export_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    await ctx.answerCbQuery('⏳ Экспортируем данные...');
    const parts = action.split('_');
    const fromDate = parts[2];
    const toDate = parts[3];
    try {
      const filePath = await exportTodaySalesToExcel(fromDate, toDate);
      await ctx.replyWithDocument({ source: filePath });
      fs.unlinkSync(filePath);
    } catch (e) {
      console.error('Error exporting sales:', e);
      await ctx.reply('❌ Ошибка при экспорте данных');
    }
    return;
  }

  // Handle sets export
  if (action.startsWith('sets_export_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    await ctx.answerCbQuery('⏳ Экспортируем данные...');
    const parts = action.split('_');
    const fromDate = parts[2];
    const toDate = parts[3];
    try {
      const filePath = await exportTodaySetsToExcel(fromDate, toDate);
      await ctx.replyWithDocument({ source: filePath });
      fs.unlinkSync(filePath);
    } catch (e) {
      console.error('Error exporting sets:', e);
      await ctx.reply('❌ Ошибка при экспорте данных');
    }
    return;
  }

  // Handle top sales export (use sales export)
  if (action.startsWith('top_export_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    await ctx.answerCbQuery('⏳ Экспортируем данные...');
    const parts = action.split('_');
    const fromDate = parts[2];
    const toDate = parts[3];
    try {
      const filePath = await exportTodaySalesToExcel(fromDate, toDate);
      await ctx.replyWithDocument({ source: filePath });
      fs.unlinkSync(filePath);
    } catch (e) {
      console.error('Error exporting top sales:', e);
      await ctx.reply('❌ Ошибка при экспорте данных');
    }
    return;
  }

  // Handle set period export
  if (action.startsWith('setperiod_export_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    await ctx.answerCbQuery('⏳ Экспортируем данные...');
    const parts = action.split('_');
    const fromDate = parts[2];
    const toDate = parts[3];
    try {
      const filePath = await exportTodaySetsToExcel(fromDate, toDate);
      await ctx.replyWithDocument({ source: filePath });
      fs.unlinkSync(filePath);
    } catch (e) {
      console.error('Error exporting set period:', e);
      await ctx.reply('❌ Ошибка при экспорте данных');
    }
    return;
  }

  // Handle average check export
  if (action.startsWith('avg_export_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    await ctx.answerCbQuery('⏳ Экспортируем данные...');
    const parts = action.split('_');
    const fromDate = parts[2];
    const toDate = parts[3];
    try {
      const filePath = await exportAverageCheckToExcel(fromDate, toDate);
      await ctx.replyWithDocument({ source: filePath });
      fs.unlinkSync(filePath);
    } catch (e) {
      console.error('Error exporting average check:', e);
      await ctx.reply('❌ Ошибка при экспорте данных');
    }
    return;
  }

  // Handle noop action
  if (action === 'noop') {
    await ctx.answerCbQuery('');
    return;
  }


  if (action.startsWith('approve_')) {
    const targetUserId = parseInt(action.split('_')[1]);
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const requestsSnapshot = await get(ref(db, 'registrationRequests'));
    const requests = requestsSnapshot.val() || {};
    let requestKey = null;
    let userData = null;
    for (const [key, req] of Object.entries(requests)) {
      if (req.userId === targetUserId) {
        requestKey = key;
        userData = req;
        break;
      }
    }
    if (!requestKey) {
      await ctx.answerCbQuery('⚠️ Заявка не найдена');
      return;
    }
    
    // Get list of iiko employees to link
    let iikoEmployees = [];
    try {
      iikoEmployees = await getAllIikoEmployees();
      console.log('✅ Found', iikoEmployees.length, 'employees in iiko');
    } catch (e) {
      console.error('❌ Failed to get iiko employees:', e.message);
    }
    
    console.log('🔹 iikoEmployees:', JSON.stringify(iikoEmployees.slice(0, 5), null, 2));
    console.log('🔹 iikoEmployees.length:', iikoEmployees.length);
    
    // Store the request data in user state temporarily
    userStates[userId] = {
      state: 'approve_select_iiko_employee',
      targetUserId,
      requestKey,
      userData,
      employees: iikoEmployees,
      currentPage: 0
    };
    
    console.log('✅ userStates[userId] set:', !!userStates[userId]);
    console.log('✅ employees in state:', userStates[userId].employees.length);
    
    // Show first page of employees
    await showEmployeeSelectionPage(ctx, userId, 0);
    await ctx.answerCbQuery();
    return;
  }
  
  // Handle pagination for employee selection
  if (action.startsWith('employee_page_')) {
    const parts = action.split('_');
    const page = parseInt(parts[2]);
    const state = userStates[userId];
    if (!state || state.state !== 'approve_select_iiko_employee') {
      await ctx.answerCbQuery('⚠️ Сессия истекла');
      return;
    }
    state.currentPage = page;
    await showEmployeeSelectionPage(ctx, userId, page);
    await ctx.answerCbQuery();
    return;
  }
  
  // Handle linking iiko employee to user (by index)
  if (action.startsWith('link_iiko_idx_')) {
    const idx = parseInt(action.split('_')[3]);
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    
    // Get the stored data from user state
    const state = userStates[userId];
    if (!state || state.state !== 'approve_select_iiko_employee') {
      await ctx.answerCbQuery('⚠️ Сессия истекла');
      return;
    }
    
    const { targetUserId, requestKey, userData, employees } = state;
    const selectedEmp = employees[idx];
    
    // Prepare user data
    const userToSave = {
      ...userData,
      status: 'approved',
      approvedAt: Date.now(),
      approvedBy: userId,
      iikoId: selectedEmp.id,
      iikoName: selectedEmp.name
    };
    
    // Save user to DB and remove request
    await set(ref(db, `users/${targetUserId}`), userToSave);
    await remove(ref(db, `registrationRequests/${requestKey}`));
    
    // Clear user state
    userStates[userId] = null;
    
    // Confirm to admin
    await ctx.editMessageText(`✅ Заявка одобрена!\nСотрудник связан с iiko: ${selectedEmp.name}`);
    try {
      await bot.telegram.sendMessage(
        targetUserId,
        '✅ Ваша заявка на регистрацию одобрена!\nТеперь вы можете использовать бот.',
        Markup.keyboard([
          ['📋 Мои задачи', '📊 Моя статистика']
        ]).resize()
      );
    } catch (e) {}
    return;
  }
  
  // Handle skip linking
  if (action === 'link_iiko_skip') {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    
    // Get the stored data from user state
    const state = userStates[userId];
    if (!state || state.state !== 'approve_select_iiko_employee') {
      await ctx.answerCbQuery('⚠️ Сессия истекла');
      return;
    }
    
    const { targetUserId, requestKey, userData } = state;
    
    // Prepare user data (no iiko linking)
    const userToSave = {
      ...userData,
      status: 'approved',
      approvedAt: Date.now(),
      approvedBy: userId
    };
    
    // Save user to DB and remove request
    await set(ref(db, `users/${targetUserId}`), userToSave);
    await remove(ref(db, `registrationRequests/${requestKey}`));
    
    // Clear user state
    userStates[userId] = null;
    
    // Confirm to admin
    await ctx.editMessageText('✅ Заявка одобрена!');
    try {
      await bot.telegram.sendMessage(
        targetUserId,
        '✅ Ваша заявка на регистрацию одобрена!\nТеперь вы можете использовать бот.',
        Markup.keyboard([
          ['📋 Мои задачи', '📊 Моя статистика']
        ]).resize()
      );
    } catch (e) {}
    return;
  }

  if (action.startsWith('reject_')) {
    const targetUserId = parseInt(action.split('_')[1]);
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const requestsSnapshot = await get(ref(db, 'registrationRequests'));
    const requests = requestsSnapshot.val() || {};
    let requestKey = null;
    for (const [key, req] of Object.entries(requests)) {
      if (req.userId === targetUserId) {
        requestKey = key;
        break;
      }
    }
    if (!requestKey) {
      await ctx.answerCbQuery('⚠️ Заявка не найдена');
      return;
    }
    await remove(ref(db, `registrationRequests/${requestKey}`));
    await ctx.editMessageText('❌ Заявка отклонена!');
    try {
      await bot.telegram.sendMessage(targetUserId, '❌ Ваша заявка на регистрацию отклонена.');
    } catch (e) {}
    return;
  }

  if (action === 'assign_user') {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const users = await getAllUsers();
    if (users.length === 0) {
      await ctx.answerCbQuery('⚠️ Нет зарегистрированных пользователей');
      return;
    }
    const keyboard = users.map(u => [Markup.button.callback(`${u.name} ${u.surname} (${u.position})`, `select_user_${u.id}`)]);
    await ctx.editMessageText('👤 Выберите пользователя:', Markup.inlineKeyboard(keyboard));
    return;
  }

  if (action === 'assign_position') {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const positions = await getUniquePositions();
    const keyboard = positions.map(p => [Markup.button.callback(p, `select_position_${encodeURIComponent(p)}`)]);
    await ctx.editMessageText('💼 Выберите должность:', Markup.inlineKeyboard(keyboard));
    return;
  }

  if (action === 'assign_none') {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    userStates[userId] = {
      ...userStates[userId],
      state: 'task_recurring'
    };
    await ctx.editMessageText('🔄 Задача повторяющаяся?', Markup.inlineKeyboard([
      [Markup.button.callback('❌ Нет', 'recurring_none')],
      [Markup.button.callback('📅 Ежедневно', 'recurring_daily')],
      [Markup.button.callback('📆 Еженедельно', 'recurring_weekly')],
      [Markup.button.callback('📅 Ежемесячно', 'recurring_monthly')]
    ]));
    return;
  }

  if (action.startsWith('select_user_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const selectedUserId = parseInt(action.split('_')[2]);
    userStates[userId] = {
      ...userStates[userId],
      state: 'task_recurring',
      assignedTo: selectedUserId
    };
    await ctx.editMessageText('🔄 Задача повторяющаяся?', Markup.inlineKeyboard([
      [Markup.button.callback('❌ Нет', 'recurring_none')],
      [Markup.button.callback('📅 Ежедневно', 'recurring_daily')],
      [Markup.button.callback('📆 Еженедельно', 'recurring_weekly')],
      [Markup.button.callback('📅 Ежемесячно', 'recurring_monthly')]
    ]));
    return;
  }

  if (action.startsWith('select_position_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const position = decodeURIComponent(action.split('_')[2]);
    userStates[userId] = {
      ...userStates[userId],
      state: 'task_recurring',
      position: position
    };
    await ctx.editMessageText('🔄 Задача повторяющаяся?', Markup.inlineKeyboard([
      [Markup.button.callback('❌ Нет', 'recurring_none')],
      [Markup.button.callback('📅 Ежедневно', 'recurring_daily')],
      [Markup.button.callback('📆 Еженедельно', 'recurring_weekly')],
      [Markup.button.callback('📅 Ежемесячно', 'recurring_monthly')]
    ]));
    return;
  }

  if (action.startsWith('deadline_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const deadlineMinutes = parseInt(action.split('_')[1]);
    const state = userStates[userId];
    
    if (deadlineMinutes === 0 || isNaN(deadlineMinutes)) {
      userStates[userId] = {
        ...state,
        state: 'task_assign_type',
        deadline: null
      };
    } else {
      const deadline = Date.now() + deadlineMinutes * 60 * 1000;
      userStates[userId] = {
        ...state,
        state: 'task_assign_type',
        deadline
      };
    }
    
    await ctx.editMessageText(
      '🎯 Выберите тип назначения:',
      Markup.inlineKeyboard([
        [Markup.button.callback('👤 Назначить пользователю', 'assign_user')],
        [Markup.button.callback('💼 Назначить по должности', 'assign_position')],
        [Markup.button.callback('❌ Без назначения', 'assign_none')]
      ])
    );
    return;
  }

  if (action.startsWith('recurring_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const recurringType = action.split('_')[1];
    let recurring = false;
    let recurringInterval = null;
    if (recurringType !== 'none') {
      recurring = true;
      recurringInterval = recurringType;
    }
    const state = userStates[userId];
    const taskRef = push(ref(db, 'tasks'));
    const taskData = {
      title: state.title,
      description: state.description,
      assignedTo: state.assignedTo || null,
      position: state.position || null,
      status: 'pending',
      createdBy: userId,
      createdAt: Date.now(),
      deadline: state.deadline || null,
      recurring,
      recurringInterval
    };
    await set(taskRef, taskData);

    if (state.assignedTo) {
      try {
        const deadlineText = state.deadline ? `\n⏰ Дедлайн: ${new Date(state.deadline).toLocaleString('ru-RU')}` : '';
        await bot.telegram.sendMessage(
          state.assignedTo,
          `📋 Вам назначена новая задача!\n\n🏷️ ${state.title}\n📝 ${state.description}${deadlineText}`,
          Markup.inlineKeyboard([
            [Markup.button.callback('✅ Принять', `user_accept_task_${taskRef.key}`)],
            [Markup.button.callback('❌ Отказаться', `user_decline_task_${taskRef.key}`)]
          ])
        );
      } catch (e) {
        console.error('Failed to send task notification:', e.message);
      }
    }

    // Send notifications to all users with the assigned position
    if (state.position) {
      try {
        const usersSnapshot = await get(ref(db, 'users'));
        const users = usersSnapshot.val() || {};
        const deadlineText = state.deadline ? `\n⏰ Дедлайн: ${new Date(state.deadline).toLocaleString('ru-RU')}` : '';
        
        for (const [userIdStr, user] of Object.entries(users)) {
          if (user.position === state.position && user.status === 'approved') {
            try {
              await bot.telegram.sendMessage(
                parseInt(userIdStr),
                `📋 Вам назначена новая задача!\n\n🏷️ ${state.title}\n📝 ${state.description}${deadlineText}`,
                Markup.inlineKeyboard([
                  [Markup.button.callback('✅ Принять', `user_accept_task_${taskRef.key}`)],
                  [Markup.button.callback('❌ Отказаться', `user_decline_task_${taskRef.key}`)]
                ])
              );
            } catch (e) {
              console.error(`Failed to send task notification to user ${userIdStr}:`, e.message);
            }
          }
        }
      } catch (e) {
        console.error('Failed to send position-based task notifications:', e.message);
      }
    }

    await ctx.editMessageText('✅ Задача создана!');
    delete userStates[userId];
    return;
  }

  if (action.startsWith('view_task_')) {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const taskId = action.split('_')[2];
    const taskSnapshot = await get(ref(db, `tasks/${taskId}`));
    if (!taskSnapshot.exists()) {
      await ctx.answerCbQuery('⚠️ Задача не найдена');
      return;
    }
    const task = taskSnapshot.val();
    let assigneeName = 'Не назначен';
    if (task.assignedTo) {
      const userSnapshot = await get(ref(db, `users/${task.assignedTo}`));
      if (userSnapshot.exists()) {
        const user = userSnapshot.val();
        assigneeName = `${user.name} ${user.surname}`;
      }
    }
    
    const deadlineText = task.deadline ? `\n⏰ Дедлайн: ${new Date(task.deadline).toLocaleString('ru-RU')}` : '';
    const statusText = task.status === 'pending' ? '⏳ В ожидании' : 
                      task.status === 'in_progress' ? '🔄 В работе' : 
                      task.status === 'completed' ? '✅ Завершена' : 
                      task.status === 'declined' ? '❌ Отклонена' : '❌ Отменена';
    
    let additionalInfo = '';
    if (task.status === 'declined' && task.declineReason) {
      additionalInfo = `\n📝 Причина отказа: ${task.declineReason}`;
    }
    if (task.status === 'cancelled' && task.reason) {
      additionalInfo = `\n📝 Причина отмены: ${task.reason}`;
    }
    
    await ctx.reply(
      `📋 Задача #${taskId.slice(0, 8)}\n\n🏷️ Заголовок: ${task.title}\n📝 Описание: ${task.description}\n👤 Исполнитель: ${assigneeName}\n💼 Должность: ${task.position || 'Не указана'}\n📊 Статус: ${statusText}${deadlineText}${additionalInfo}\n🔄 Повторяющаяся: ${task.recurring ? 'Да' : 'Нет'}\n📅 Дата создания: ${new Date(task.createdAt).toLocaleDateString('ru-RU')}`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🔄 В работу', `start_task_${taskId}`)],
        [Markup.button.callback('✅ Завершить', `complete_task_${taskId}`)],
        [Markup.button.callback('❌ Отменить', `cancel_task_${taskId}`)]
      ])
    );
    return;
  }

  if (action.startsWith('start_task_')) {
    const taskId = action.split('_')[2];
    const taskSnapshot = await get(ref(db, `tasks/${taskId}`));
    const oldTask = taskSnapshot.val();
    await update(ref(db, `tasks/${taskId}`), { status: 'in_progress', startedAt: Date.now(), startedBy: userId });
    await ctx.answerCbQuery('✅ Задача начата!');
    await ctx.deleteMessage();
    return;
  }

  if (action.startsWith('complete_task_')) {
    const taskId = action.split('_')[2];
    const taskSnapshot = await get(ref(db, `tasks/${taskId}`));
    const oldTask = taskSnapshot.val();
    
    // Clear reminder timer if exists
    if (reminderTimers[taskId]) {
      clearInterval(reminderTimers[taskId]);
      delete reminderTimers[taskId];
    }
    
    await update(ref(db, `tasks/${taskId}`), { status: 'completed', completedAt: Date.now(), completedBy: userId });
    if (oldTask.recurring && oldTask.recurringInterval) {
      const newTaskRef = push(ref(db, 'tasks'));
      let newCreatedAt = Date.now();
      if (oldTask.recurringInterval === 'daily') newCreatedAt += 24 * 60 * 60 * 1000;
      if (oldTask.recurringInterval === 'weekly') newCreatedAt += 7 * 24 * 60 * 60 * 1000;
      if (oldTask.recurringInterval === 'monthly') newCreatedAt += 30 * 24 * 60 * 60 * 1000;
      await set(newTaskRef, {
        title: oldTask.title,
        description: oldTask.description,
        assignedTo: oldTask.assignedTo,
        position: oldTask.position,
        status: 'pending',
        createdBy: oldTask.createdBy,
        createdAt: newCreatedAt,
        recurring: true,
        recurringInterval: oldTask.recurringInterval
      });
    }
    await ctx.answerCbQuery('✅ Задача завершена!');
    await ctx.deleteMessage();
    return;
  }

  if (action.startsWith('cancel_task_')) {
    const taskId = action.split('_')[2];
    
    // Clear reminder timer if exists
    if (reminderTimers[taskId]) {
      clearInterval(reminderTimers[taskId]);
      delete reminderTimers[taskId];
    }
    
    userStates[userId] = {
      state: 'cancel_reason',
      taskId
    };
    await ctx.answerCbQuery('Введите причину отмены:');
    await ctx.editMessageText('❌ Введите причину отмены задачи:');
    return;
  }

  if (action.startsWith('user_accept_task_')) {
    const taskId = action.split('_')[3];
    const taskSnapshot = await get(ref(db, `tasks/${taskId}`));
    const oldTask = taskSnapshot.val();
    await update(ref(db, `tasks/${taskId}`), {
      status: 'in_progress',
      startedAt: Date.now(),
      startedBy: userId,
      acceptedAt: Date.now()
    });
    await ctx.answerCbQuery('✅ Задача принята!');
    await ctx.deleteMessage();
    
    // Immediately request photo report
    userStates[userId] = {
      state: 'task_complete_photo',
      taskId
    };
    await ctx.reply('📸 Отправьте фото отчет для завершения задачи:', Markup.keyboard([['📸 Отправить фото']]).resize());
    
    // Start 2-minute reminder timer with the user who accepted
    startReminderTimer(taskId, userId, oldTask.title);
    return;
  }

  if (action.startsWith('user_decline_task_')) {
    const taskId = action.split('_')[3];
    userStates[userId] = {
      state: 'task_decline_reason',
      taskId
    };
    await ctx.answerCbQuery('Введите причину отказа:');
    await ctx.reply('❌ Введите причину отказа от задачи (обязательно):');
    return;
  }

  if (action.startsWith('user_complete_task_')) {
    const taskId = action.split('_')[3];
    userStates[userId] = {
      state: 'task_complete_photo',
      taskId
    };
    await ctx.answerCbQuery('Сейчас отправьте фото отчета:');
    await ctx.reply('📸 Отправьте фото отчета для завершения задачи:', Markup.keyboard([['📸 Отправить фото']]).resize());
    return;
  }

  if (action === 'general_stats') {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const tasksSnapshot = await get(ref(db, 'tasks'));
    const tasks = tasksSnapshot.val() || {};
    const tasksArray = Object.values(tasks);
    const users = await getAllUsers();
    const statusCounts = { pending: 0, in_progress: 0, completed: 0, cancelled: 0 };
    for (const task of tasksArray) statusCounts[task.status] = (statusCounts[task.status] || 0) + 1;
    const stats = {
      '👥 Всего сотрудников': users.length,
      '📋 Всего задач': tasksArray.length,
      '⏳ В ожидании': statusCounts.pending,
      '🔄 В работе': statusCounts.in_progress,
      '✅ Завершено': statusCounts.completed,
      '❌ Отменено': statusCounts.cancelled,
      '📅 Дата отчета': new Date().toLocaleDateString('ru-RU')
    };
    await ctx.reply(createBeautifulTextReport(stats, 'ОБЩАЯ СТАТИСТИКА'));
    return;
  }

  if (action === 'photo_reports_stats') {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    const reportsSnapshot = await get(ref(db, 'photoReports'));
    const reports = reportsSnapshot.val() || {};
    const reportsArray = Object.values(reports);
    const userReportCounts = {};
    for (const report of reportsArray) {
      if (!userReportCounts[report.userName]) userReportCounts[report.userName] = 0;
      userReportCounts[report.userName]++;
    }
    let message = '📸 Статистика фотоотчетов:\n\n';
    if (Object.keys(userReportCounts).length === 0) {
      message = '📸 Нет фотоотчетов';
    } else {
      for (const [userName, count] of Object.entries(userReportCounts)) {
        message += `👤 ${userName}: ${count} отчетов\n`;
      }
    }
    await ctx.reply(message);
    return;
  }

  if (action === 'export_tasks_excel') {
    if (!await isAdmin(userId)) {
      await ctx.answerCbQuery('❌ Нет доступа');
      return;
    }
    await ctx.answerCbQuery('⏳ Генерируем отчет...');
    const tasksSnapshot = await get(ref(db, 'tasks'));
    const tasks = tasksSnapshot.val() || {};
    const tasksArray = [];
    for (const [id, task] of Object.entries(tasks)) {
      let assigneeName = 'Не назначен';
      if (task.assignedTo) {
        const userSnapshot = await get(ref(db, `users/${task.assignedTo}`));
        if (userSnapshot.exists()) {
          const user = userSnapshot.val();
          assigneeName = `${user.name} ${user.surname}`;
        }
      }
      tasksArray.push({ id, ...task, assigneeName });
    }
    const fileName = `tasks_report_${Date.now()}.xlsx`;
    const filePath = await createExcelReport(tasksArray, fileName);
    await ctx.replyWithDocument({ source: filePath });
    fs.unlink(filePath, (err) => {});
    return;
  }

  await ctx.answerCbQuery();
});

// Photo handler
bot.on('photo', async (ctx) => {
  const userId = ctx.from.id;
  const state = userStates[userId];
  
  console.log('Photo received from user:', userId, 'State:', state);

  if (state && state.state === 'photo_send') {
    // Regular photo report
    const userSnapshot = await get(ref(db, `users/${userId}`));
    const user = userSnapshot.val();
    const reportRef = push(ref(db, 'photoReports'));
    const photoFileId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
    await set(reportRef, {
      userId,
      userName: `${user.name} ${user.surname}`,
      userPosition: user.position,
      description: state.description,
      photoFileId,
      createdAt: Date.now()
    });
    const groupsSnapshot = await get(ref(db, 'reportGroups'));
    const groups = groupsSnapshot.val() || {};
    for (const [groupId, group] of Object.entries(groups)) {
      try {
        await bot.telegram.sendPhoto(groupId, photoFileId, {
          caption: `📸 Фотоотчет\n👤 ${user.name} ${user.surname}\n💼 ${user.position}\n\n${state.description}`
        });
      } catch (e) {
        console.error('Failed to send photo to group:', e.message);
      }
    }
    await ctx.reply('✅ Фотоотчет отправлен!');
    delete userStates[userId];
    return;
  }

  if (state && state.state === 'task_complete_photo') {
    // Completing task with photo report
    const userSnapshot = await get(ref(db, `users/${userId}`));
    const user = userSnapshot.val();
    const taskId = state.taskId;
    const taskSnapshot = await get(ref(db, `tasks/${taskId}`));
    const oldTask = taskSnapshot.val();

    const reportRef = push(ref(db, 'photoReports'));
    const photoFileId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
    await set(reportRef, {
      userId,
      userName: `${user.name} ${user.surname}`,
      userPosition: user.position,
      description: `Отчет по задаче "${oldTask.title}"`,
      photoFileId,
      taskId,
      createdAt: Date.now()
    });

    // Send to report groups
    const groupsSnapshot = await get(ref(db, 'reportGroups'));
    const groups = groupsSnapshot.val() || {};
    for (const [groupId, group] of Object.entries(groups)) {
      try {
        await bot.telegram.sendPhoto(groupId, photoFileId, {
          caption: `📸 Фотоотчет по задаче!\n👤 ${user.name} ${user.surname}\n💼 ${user.position}\n🏷️ ${oldTask.title}`
        });
      } catch (e) {}
    }

    // Clear reminder timer if exists
    if (reminderTimers[taskId]) {
      clearInterval(reminderTimers[taskId]);
      delete reminderTimers[taskId];
    }

    await update(ref(db, `tasks/${taskId}`), {
      status: 'completed',
      completedAt: Date.now(),
      completedBy: userId,
      reportId: reportRef.key
    });

    if (oldTask.recurring && oldTask.recurringInterval) {
      const newTaskRef = push(ref(db, 'tasks'));
      let newCreatedAt = Date.now();
      if (oldTask.recurringInterval === 'daily') newCreatedAt += 24 * 60 * 60 * 1000;
      if (oldTask.recurringInterval === 'weekly') newCreatedAt += 7 * 24 * 60 * 60 * 1000;
      if (oldTask.recurringInterval === 'monthly') newCreatedAt += 30 * 24 * 60 * 60 * 1000;
      await set(newTaskRef, {
        title: oldTask.title,
        description: oldTask.description,
        assignedTo: oldTask.assignedTo,
        position: oldTask.position,
        status: 'pending',
        createdBy: oldTask.createdBy,
        createdAt: newCreatedAt,
        recurring: true,
        recurringInterval: oldTask.recurringInterval
      });
    }

    await ctx.reply('✅ Задача завершена и фотоотчет отправлен!', Markup.keyboard([
      ['📋 Мои задачи', '📸 Фотоотчет'],
      ['💳 Карта лояльности', '📊 Моя статистика']
    ]).resize());
    delete userStates[userId];
    return;
  }
});

// Command /addgroup
bot.command('addgroup', async (ctx) => {
  if (!await isAdmin(ctx.from.id)) return;
  if (!ctx.chat.type.includes('group') && !ctx.chat.type.includes('supergroup')) {
    await ctx.reply('❌ Эта команда работает только в группах');
    return;
  }
  const groupId = ctx.chat.id;
  const groupName = ctx.chat.title;
  await set(ref(db, `reportGroups/${groupId}`), {
    name: groupName,
    addedAt: Date.now(),
    addedBy: ctx.from.id
  });
  await ctx.reply(`✅ Группа "${groupName}" добавлена для фотоотчетов!`);
});

// Last - handle text for states
bot.on('text', async (ctx) => {
  console.log('TEXT RECEIVED! User:', ctx.from.id, 'Text:', ctx.message.text);
  const userId = ctx.from.id;
  const state = userStates[userId];

  if (state) {
    if (state.state === 'reg_name') {
      userStates[userId] = { state: 'reg_surname', name: ctx.message.text };
      await ctx.reply('✏️ Введите вашу фамилию:');
      return;
    }
    if (state.state === 'reg_surname') {
      userStates[userId] = {
        state: 'reg_position',
        name: state.name,
        surname: ctx.message.text
      };
      await ctx.reply('💼 Выберите вашу должность:', Markup.keyboard(PREDEFINED_POSITIONS.map(p => [p])).resize());
      return;
    }
    if (state.state === 'reg_position' && PREDEFINED_POSITIONS.includes(ctx.message.text)) {
      const requestRef = push(ref(db, 'registrationRequests'));
      await set(requestRef, {
        userId,
        username: ctx.from.username || 'Нет никнейма',
        name: state.name,
        surname: state.surname,
        position: ctx.message.text,
        status: 'pending',
        createdAt: Date.now()
      });
      await ctx.reply('✅ Заявка на регистрацию отправлена!\nОжидайте подтверждения администратора.');
      await notifyAdminsAboutNewRequest(userId, {
        name: state.name,
        surname: state.surname,
        position: ctx.message.text,
        username: ctx.from.username
      });
      delete userStates[userId];
      return;
    }

    if (state.state === 'task_title') {
      userStates[userId] = { state: 'task_desc', title: ctx.message.text };
      await ctx.reply('📝 Введите описание задачи:');
      return;
    }
    if (state.state === 'task_desc') {
      userStates[userId] = {
        state: 'task_deadline',
        title: state.title,
        description: ctx.message.text
      };
      await ctx.reply(
        '⏰ Выберите дедлайн для задачи:',
        Markup.inlineKeyboard([
          [Markup.button.callback('⚡ 30 минут', 'deadline_30')],
          [Markup.button.callback('⏰ 1 час', 'deadline_60')],
          [Markup.button.callback('🕐 2 часа', 'deadline_120')],
          [Markup.button.callback('📅 4 часа', 'deadline_240')],
          [Markup.button.callback('🗓️ 8 часов', 'deadline_480')],
          [Markup.button.callback('📆 24 часа', 'deadline_1440')],
          [Markup.button.callback('⏳ Без дедлайна', 'deadline_none')]
        ])
      );
      return;
    }

    if (state.state === 'task_deadline') {
      // This will be handled by callback, but we need text handler for custom input
      return;
    }

    if (state.state === 'photo_desc') {
      userStates[userId] = { state: 'photo_send', description: ctx.message.text };
      await ctx.reply('📸 Теперь отправьте фото для отчета:');
      return;
    }

    if (state.state === 'loyalty_phone') {
      userStates[userId] = { state: 'loyalty_name', phone: ctx.message.text };
      await ctx.reply('👤 Введите имя гостя:');
      return;
    }
    if (state.state === 'loyalty_name') {
      const loyaltyRef = push(ref(db, 'loyaltyCards'));
      await set(loyaltyRef, {
        phone: state.phone,
        name: ctx.message.text,
        addedBy: userId,
        addedAt: Date.now(),
        points: 0
      });
      await ctx.reply(`✅ Карта лояльности для ${ctx.message.text} (${state.phone}) создана!`);
      delete userStates[userId];
      return;
    }

    if (state.state === 'add_admin') {
      const newAdminId = parseInt(ctx.message.text);
      await set(ref(db, `admins/${newAdminId}`), {
        addedBy: userId,
        addedAt: Date.now()
      });
      await ctx.reply('✅ Администратор добавлен!');
      delete userStates[userId];
      return;
    }

    if (state.state === 'cancel_reason') {
      const taskId = state.taskId;
      const taskSnapshot = await get(ref(db, `tasks/${taskId}`));
      const oldTask = taskSnapshot.val();
      
      // Clear reminder timer if exists
      if (reminderTimers[taskId]) {
        clearInterval(reminderTimers[taskId]);
        delete reminderTimers[taskId];
      }
      
      await update(ref(db, `tasks/${taskId}`), {
        status: 'cancelled',
        cancelledAt: Date.now(),
        reason: ctx.message.text
      });
      await ctx.reply('✅ Задача отменена с указанием причины!');
      delete userStates[userId];
      return;
    }

    if (state.state === 'task_decline_reason') {
      const taskId = state.taskId;
      const reason = ctx.message.text.trim();
      
      if (!reason) {
        await ctx.reply('❌ Вы должны указать причину отказа!');
        return;
      }
      
      const taskSnapshot = await get(ref(db, `tasks/${taskId}`));
      const oldTask = taskSnapshot.val();
      
      await update(ref(db, `tasks/${taskId}`), {
        status: 'declined',
        declinedAt: Date.now(),
        declinedBy: userId,
        declineReason: reason
      });
      
      // Clear reminder timer if exists
      if (reminderTimers[taskId]) {
        clearInterval(reminderTimers[taskId]);
        delete reminderTimers[taskId];
      }
      
      await ctx.reply('✅ Задача отклонена. Причина сохранена.');
      delete userStates[userId];
      return;
    }
  }
});

// Глобальный обработчик ошибок для бота
bot.catch((err, ctx) => {
  console.error('❌ Ошибка в боте:', err);
  if (ctx && ctx.reply) {
    ctx.reply('❌ Произошла ошибка, попробуйте снова').catch(console.error);
  }
});

// Запускаем бота
bot.launch()
  .then(() => {
    console.log('✅ Бот успешно запущен!');
  })
  .catch((err) => {
    console.error('❌ Ошибка запуска бота:', err);
  });

// Enable graceful stop
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
