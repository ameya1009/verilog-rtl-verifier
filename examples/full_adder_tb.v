module full_adder_2stage_tb;
  reg clk;
  reg rst_n;
  reg [3:0] A;
  reg [3:0] B;
  reg Cin;
  wire [3:0] Sum;
  wire Cout;

  always #5 clk = ~clk;

  full_adder_2stage dut (
    .clk(clk),
    .rst_n(rst_n),
    .A(A),
    .B(B),
    .Cin(Cin),
    .Sum(Sum),
    .Cout(Cout)
  );

  initial begin
    clk = 1'b0;
    rst_n = 1'b0;
    A = 4'd0;
    B = 4'd0;
    Cin = 1'b0;

    #12 rst_n = 1'b1;
    A = 4'd2;
    B = 4'd3;
    Cin = 1'b0;
    @(posedge clk);
    @(posedge clk);
    #1;
    if (Sum !== 4'd5 || Cout !== 1'b0) $error("Expected Sum=5, Cout=0");

    A = 4'd15;
    B = 4'd15;
    Cin = 1'b1;
    @(posedge clk);
    @(posedge clk);
    #1;
    if (Sum !== 4'd15 || Cout !== 1'b1) $error("Expected Sum=15, Cout=1");

    $finish;
  end
endmodule
