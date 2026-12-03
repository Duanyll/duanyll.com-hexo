// 给每个代码块加一个复制按钮。代码块的结构见 css/_common/code.styl。
document.querySelectorAll('.md-text div.sourceCode').forEach(block => {
  const config = stellar.plugins.copycode
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'copy-btn'
  button.innerText = config.default_text
  block.appendChild(button)

  // 显示一会儿结果，再变回原样
  let timer = null
  const flash = (text, state) => {
    button.innerText = text
    button.classList.add(state)
    clearTimeout(timer)
    timer = setTimeout(() => {
      button.innerText = config.default_text
      button.classList.remove(state)
    }, 3000)
  }

  button.addEventListener('click', async () => {
    // 行号是 CSS 画的，不在文本里
    const code = block.querySelector('pre').innerText
    try {
      await navigator.clipboard.writeText(code)
      flash(config.success_text, 'success')
    } catch (error) {
      flash('复制失败', 'warning')
    }
  })
})
