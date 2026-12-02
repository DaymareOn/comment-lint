using Xunit;

namespace Sample
{
    public class Calculator
    {
        /// <summary>Sums the values, skipping negatives.</summary>
        public int Sum(int[] values)
        {
            var total = 0;
            foreach (var v in values) { if (v > 0) total += v; }
            return total;
        }

        public int Total(int[] values)
        {
            var total = 0;
            foreach (var v in values) { total += v; }
            return total;
        }

        public int One() => 1;

        [Fact]
        public void Issue115_Works()
        {
            if (true) { }
        }

        // fixed in the next release
        public string Name = "// not a comment";
    }
}
